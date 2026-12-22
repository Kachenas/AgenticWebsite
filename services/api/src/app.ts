import { randomUUID } from "node:crypto";

import type { ApiError } from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import type { AgentRegistry } from "@atlas/agents";
import { REDACT_PATHS, loggerOptions } from "@atlas/observability";
import {
  DeveloperCommandError,
  FactoryCommandError,
  QaCommandError,
  TaskCommandError,
  WorkflowCommandError,
  WorkspaceCommandError,
  type DeveloperExecutionService,
  type WebsiteFactory,
  type QaService,
  type TaskService,
  type WorkflowEngine,
  type WorkspaceService,
} from "@atlas/orchestrator";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";

import { registerAuth, type AuthConfig } from "./auth.js";
import { registerTracing } from "./telemetry.js";
import { HttpError } from "./errors.js";
import { RealtimeGateway } from "./realtime/gateway.js";
import {
  EventPublisher,
  type PublisherOptions,
  type PublisherSource,
} from "./realtime/publisher.js";
import { registerMonitoringRoutes, type MonitoringRouteOptions } from "./routes/monitoring.js";
import { registerOfficeRoutes } from "./routes/office.js";
import type { ReadinessCheck } from "./readiness.js";
import { registerExecutionRoutes } from "./routes/execution.js";
import { registerFactoryRoutes } from "./routes/factory.js";
import { registerWorkerRoutes, type WorkerRouteOptions } from "./routes/workers.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerQaRoutes } from "./routes/qa.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import { registerWorkflowRoutes } from "./routes/workflows.js";
import type { WorkflowQueries } from "./workflows/queries.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Present when realtime is enabled (ADR-012). */
    realtime?: { gateway: RealtimeGateway; publisher: EventPublisher };
    /** Every registered route (method and path), for the authorization review (Phase 11). */
    routeTable: { method: string; url: string }[];
  }
  interface FastifyRequest {
    /** Caller-supplied `x-correlation-id` when valid, otherwise the request id. */
    correlationId: string;
  }
}

/** Audit actor for an authenticated request (ADR-011). */
export function actorFor(request: FastifyRequest): Actor {
  return { type: "user", id: request.user?.id ?? "anonymous" };
}

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const BODY_LIMIT_BYTES = 256 * 1024;

export interface AppDependencies {
  projects: ProjectRepository;
  readinessChecks: Readonly<Record<string, ReadinessCheck>>;
  /** Authentication (ADR-011). Required: the server uses `token`; tests may use `disabled`. */
  auth: AuthConfig;
  /** Realtime notifications (ADR-012); the gateway is attached when provided. */
  realtime?: { source: PublisherSource; options?: PublisherOptions };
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
  /** Execution workers and the job queue (Phase 12, ADR-017). */
  workers?: Omit<WorkerRouteOptions, "resolveActor">;
  /** Website factory: templates, scaffolds, deliveries (Phase 10, ADR-015). */
  factory?: WebsiteFactory;
  /** Monitoring, budgets, traces, and evaluations (Phase 9, ADR-014). */
  monitoring?: Omit<MonitoringRouteOptions, "projects" | "resolveActor">;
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
  // Shared Atlas logger options: secret redaction and trace ids on every line (ADR-014).
  const base = loggerOptions({ level: options.level });
  return {
    ...base,
    redact: { paths: [...REDACT_PATHS, 'req.headers["x-api-key"]'], censor: "[REDACTED]" },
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
  const routeTable: { method: string; url: string }[] = [];
  app.decorate("routeTable", routeTable);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) {
      if (method !== "HEAD") routeTable.push({ method, url: route.url });
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    const header = request.headers["x-correlation-id"];
    request.correlationId =
      typeof header === "string" && CORRELATION_ID_PATTERN.test(header) ? header : request.id;
    void reply.header("x-request-id", request.id);
    void reply.header("x-correlation-id", request.correlationId);
  });
  registerTracing(app);

  const authenticator = await registerAuth(app, deps.auth);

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

    if (error instanceof FactoryCommandError) {
      const [status, code] = (
        {
          not_found: [404, "not_found"],
          conflict: [409, "conflict"],
          no_template: [409, "conflict"],
          workspace_unavailable: [503, "service_unavailable"],
        } as const
      )[error.code];
      return reply.code(status).send(errorBody(request.id, code, error.message));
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
  const resolveActor = actorFor;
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
    registerOfficeRoutes(app, {
      queries: deps.workflows.queries,
      projects: deps.projects,
      ...(deps.execution?.qa ? { qa: deps.execution.qa } : {}),
    });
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

  if (deps.workers) {
    registerWorkerRoutes(app, { ...deps.workers, resolveActor });
  }

  if (deps.factory) {
    registerFactoryRoutes(app, { factory: deps.factory, projects: deps.projects, resolveActor });
  }

  if (deps.monitoring) {
    registerMonitoringRoutes(app, { ...deps.monitoring, projects: deps.projects, resolveActor });
  }

  if (deps.realtime) {
    const allowedOrigins = deps.auth.mode === "token" ? deps.auth.allowedOrigins : [];
    const gateway = new RealtimeGateway(app, authenticator, { allowedOrigins });
    const publisher = new EventPublisher(
      deps.realtime.source,
      (event) => {
        gateway.publish(event);
      },
      () => {
        gateway.resync();
      },
      {
        onError: (error) => {
          app.log.warn({ err: error }, "event publisher poll failed");
        },
        ...deps.realtime.options,
      },
    );
    app.addHook("onReady", () => publisher.start());
    app.addHook("onClose", async () => {
      await publisher.stop();
      await gateway.close();
    });
    app.decorate("realtime", { gateway, publisher });
  }

  await app.ready();
  return app;
}
