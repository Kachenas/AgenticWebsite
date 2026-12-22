import { randomUUID } from "node:crypto";

import type { ApiError } from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import type { AgentRegistry } from "@atlas/agents";
import {
  DeveloperCommandError,
  QaCommandError,
  TaskCommandError,
  WorkflowCommandError,
  WorkspaceCommandError,
  type DeveloperExecutionService,
  type QaService,
  type TaskService,
  type WorkflowEngine,
  type WorkspaceService,
} from "@atlas/orchestrator";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";

import { HttpError } from "./errors.js";
import type { ReadinessCheck } from "./readiness.js";
import { registerExecutionRoutes } from "./routes/execution.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerQaRoutes } from "./routes/qa.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import { registerWorkflowRoutes } from "./routes/workflows.js";
import type { WorkflowQueries } from "./workflows/queries.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Caller-supplied `x-correlation-id` when valid, otherwise the request id. */
    correlationId: string;
  }
}

/** Single local user until the authentication ADR; see ADR-004 §3. */
export const LOCAL_USER_ACTOR: Actor = { type: "user", id: "local-user" };

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const BODY_LIMIT_BYTES = 256 * 1024;

export interface AppDependencies {
  projects: ProjectRepository;
  readinessChecks: Readonly<Record<string, ReadinessCheck>>;
  resolveActor?: () => Actor;
  /** Planning workflows (Phase 3); routes are registered only when provided. */
  workflows?: { engine: WorkflowEngine; queries: WorkflowQueries };
  /** Tasks and the agent registry (Phase 4); routes are registered only when provided. */
  tasks?: { service: TaskService; registry: AgentRegistry; agentIds: ReadonlyMap<string, string> };
  /** Workspaces and developer execution (Phase 5); routes are registered only when provided. */
  execution?: {
    workspaces: WorkspaceService;
    developer: DeveloperExecutionService;
    qa?: QaService;
  };
}

export interface AppOptions {
  logger?: FastifyServerOptions["logger"];
  readinessTimeoutMs?: number;
}

/** Pino options shared by the server; redacts credentials if headers are ever logged. */
export function createLoggerOptions(options: {
  level: string;
  pretty: boolean;
}): Exclude<FastifyServerOptions["logger"], boolean | undefined> {
  return {
    level: options.level,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'req.headers["x-api-key"]',
        'res.headers["set-cookie"]',
      ],
      censor: "[REDACTED]",
    },
    ...(options.pretty
      ? { transport: { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss.l" } } }
      : {}),
  };
}

function errorBody(
  requestId: string,
  code: ApiError["error"]["code"],
  message: string,
  issues?: ApiError["error"]["issues"],
): ApiError {
  return { error: { code, message, requestId, ...(issues ? { issues } : {}) } };
}

function hasStatusCode(error: unknown): error is { statusCode: number; message: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    typeof error.statusCode === "number" &&
    "message" in error &&
    typeof error.message === "string"
  );
}

export async function buildApp(
  deps: AppDependencies,
  options: AppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: BODY_LIMIT_BYTES,
    // Request ids are always server-generated; callers correlate via x-correlation-id.
    requestIdHeader: false,
    genReqId: () => randomUUID(),
  });

  app.decorateRequest("correlationId", "");

  app.addHook("onRequest", async (request, reply) => {
    const header = request.headers["x-correlation-id"];
    request.correlationId =
      typeof header === "string" && CORRELATION_ID_PATTERN.test(header) ? header : request.id;
    void reply.header("x-request-id", request.id);
    void reply.header("x-correlation-id", request.correlationId);
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof TaskCommandError) {
      const status = { not_found: 404, conflict: 409, validation_error: 400 }[error.code];
      return reply
        .code(status)
        .send(errorBody(request.id, error.code, error.message, error.issues));
    }

    if (error instanceof WorkflowCommandError) {
      const status = { not_found: 404, conflict: 409, validation_error: 400, budget_exceeded: 409 }[
        error.code
      ];
      return reply
        .code(status)
        .send(errorBody(request.id, error.code, error.message, error.issues));
    }

    if (error instanceof WorkspaceCommandError) {
      const [status, code] = (
        {
          not_found: [404, "not_found"],
          conflict: [409, "conflict"],
          workspace_unavailable: [503, "service_unavailable"],
        } as const
      )[error.code];
      return reply.code(status).send(errorBody(request.id, code, error.message));
    }

    if (error instanceof QaCommandError) {
      const status = { not_found: 404, conflict: 409, budget_exceeded: 409 }[error.code];
      return reply.code(status).send(errorBody(request.id, error.code, error.message));
    }

    if (error instanceof DeveloperCommandError) {
      const status = { not_found: 404, conflict: 409, budget_exceeded: 409 }[error.code];
      return reply.code(status).send(errorBody(request.id, error.code, error.message));
    }

    if (error instanceof HttpError) {
      return reply
        .code(error.statusCode)
        .send(errorBody(request.id, error.code, error.message, error.issues));
    }

    // Fastify's own client errors (malformed JSON, unsupported media type, body too large).
    if (hasStatusCode(error) && error.statusCode >= 400 && error.statusCode < 500) {
      return reply
        .code(error.statusCode)
        .send(errorBody(request.id, "validation_error", error.message));
    }

    request.log.error({ err: error }, "unhandled request error");
    return reply.code(500).send(errorBody(request.id, "internal_error", "Internal server error"));
  });

  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send(errorBody(request.id, "not_found", "Route not found"));
  });

  registerHealthRoutes(app, {
    readinessChecks: deps.readinessChecks,
    ...(options.readinessTimeoutMs === undefined
      ? {}
      : { readinessTimeoutMs: options.readinessTimeoutMs }),
  });
  const resolveActor = deps.resolveActor ?? (() => LOCAL_USER_ACTOR);
  registerProjectRoutes(app, { projects: deps.projects, resolveActor });
  if (deps.tasks) {
    registerTaskRoutes(app, {
      tasks: deps.tasks.service,
      registry: deps.tasks.registry,
      agentIds: deps.tasks.agentIds,
      projects: deps.projects,
      resolveActor,
    });
  }
  if (deps.workflows) {
    registerWorkflowRoutes(app, { ...deps.workflows, projects: deps.projects, resolveActor });
  }
  if (deps.execution) {
    registerExecutionRoutes(app, { ...deps.execution, projects: deps.projects, resolveActor });
    if (deps.execution.qa && deps.tasks) {
      registerQaRoutes(app, {
        qa: deps.execution.qa,
        tasks: deps.tasks.service,
        projects: deps.projects,
        resolveActor,
      });
    }
  }

  await app.ready();
  return app;
}
