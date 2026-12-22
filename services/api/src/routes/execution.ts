import {
  agentRunIdParamsSchema,
  projectIdParamsSchema,
  purgeWorkspaceInputSchema,
  taskIdParamsSchema,
  workspaceIdParamsSchema,
} from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import {
  toWorkspaceDto,
  type DeveloperExecutionService,
  type QaService,
  type WorkspaceService,
} from "@atlas/orchestrator";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { requireRole } from "../auth.js";
import { notFound, parseOrThrow } from "../errors.js";

export interface ExecutionRouteOptions {
  workspaces: WorkspaceService;
  developer: DeveloperExecutionService;
  qa?: QaService;
  projects: ProjectRepository;
  resolveActor: (request: FastifyRequest) => Actor;
}

/** Workspaces and developer execution (Phase 5, ADR-009). */
export function registerExecutionRoutes(
  app: FastifyInstance,
  options: ExecutionRouteOptions,
): void {
  const { workspaces, developer, projects } = options;
  const context = (request: FastifyRequest) => ({
    actor: options.resolveActor(request),
    correlationId: request.correlationId,
  });
  const requireProject = async (projectId: string) => {
    if (!(await projects.getById(projectId))) throw notFound("Project not found");
  };

  // ---------------------------------------------------------------- workspaces

  /** Create (or return) the project's workspace and make sure its container is running. */
  app.post("/projects/:projectId/workspaces", async (request, reply) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    await requireProject(projectId);
    const row = await workspaces.ensureForProject(projectId, context(request));
    request.log.info({ workspaceId: row.id, projectId }, "workspace ready");
    return reply.code(201).send(toWorkspaceDto(row));
  });

  app.get("/projects/:projectId/workspaces", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    await requireProject(projectId);
    return { items: await workspaces.list(projectId) };
  });

  app.get("/workspaces/:workspaceId", async (request) => {
    const { workspaceId } = parseOrThrow(workspaceIdParamsSchema, request.params, "params");
    const detail = await workspaces.detail(workspaceId);
    if (!detail) throw notFound("Workspace not found");
    return detail;
  });

  /** Remove the container. Workspace files are kept (deleting them needs separate approval). */
  app.post("/workspaces/:workspaceId/destroy", async (request) => {
    const { workspaceId } = parseOrThrow(workspaceIdParamsSchema, request.params, "params");
    const workspace = await workspaces.destroy(workspaceId, context(request));
    request.log.info({ workspaceId }, "workspace destroyed");
    return workspace;
  });

  /**
   * Delete a destroyed workspace's files (Phase 11). Destructive and irreversible: owner only,
   * the body must repeat the workspace id, and the request and result are audited.
   */
  app.post("/workspaces/:workspaceId/purge", async (request) => {
    requireRole(request, "owner");
    const { workspaceId } = parseOrThrow(workspaceIdParamsSchema, request.params, "params");
    const { confirm } = parseOrThrow(purgeWorkspaceInputSchema, request.body ?? {}, "body");
    const workspace = await workspaces.purge(workspaceId, confirm, context(request));
    request.log.warn({ workspaceId }, "workspace files purged");
    return workspace;
  });

  // ---------------------------------------------------------------- execution

  /** Start the Full-stack Developer on a ready task. Runs in the background; poll the run. */
  app.post("/tasks/:taskId/execute", async (request, reply) => {
    const { taskId } = parseOrThrow(taskIdParamsSchema, request.params, "params");
    const execution = await developer.start(taskId, context(request));
    request.log.info({ taskId, agentRunId: execution.agentRunId }, "developer run started");
    return reply.code(202).send(execution);
  });

  app.post("/agent-runs/:runId/cancel", async (request) => {
    const { runId } = parseOrThrow(agentRunIdParamsSchema, request.params, "params");
    const current = await developer.runStatus(runId);
    if (!current) throw notFound("Agent run not found");
    // Developer and QA runs are cancellable; planning runs are cancelled via their workflow.
    if (current.agentKey === "qa-engineer" && options.qa)
      await options.qa.cancelRun(runId, context(request));
    else await developer.cancel(runId, context(request));
    const run = await developer.runStatus(runId);
    request.log.info({ runId, status: run?.status }, "developer run cancel requested");
    return { agentRunId: runId, status: run?.status ?? "unknown" };
  });

  app.get("/agent-runs/:runId/tool-calls", async (request) => {
    const { runId } = parseOrThrow(agentRunIdParamsSchema, request.params, "params");
    if (!(await developer.runStatus(runId))) throw notFound("Agent run not found");
    return { items: await developer.listToolCalls(runId) };
  });
}
