import {
  artifactIdParamsSchema,
  defectIdParamsSchema,
  listDefectsQuerySchema,
  projectIdParamsSchema,
  qaLoopIdParamsSchema,
  startQaInputSchema,
  taskIdParamsSchema,
} from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import type { QaService, TaskService } from "@atlas/orchestrator";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { notFound, parseOrThrow } from "../errors.js";

export interface QaRouteOptions {
  qa: QaService;
  tasks: TaskService;
  projects: ProjectRepository;
  resolveActor: (request: FastifyRequest) => Actor;
}

/** QA verification, defects, the feedback loop, and evidence artifacts (Phase 6, ADR-010). */
export function registerQaRoutes(app: FastifyInstance, options: QaRouteOptions): void {
  const { qa, tasks, projects } = options;
  const context = (request: FastifyRequest) => ({
    actor: options.resolveActor(request),
    correlationId: request.correlationId,
  });
  const requireTask = async (taskId: string) => {
    if (!(await tasks.getTask(taskId))) throw notFound("Task not found");
  };

  /** Verify a task in review: preview, test plan, isolated browser run, defects. */
  app.post("/tasks/:taskId/qa", async (request, reply) => {
    const { taskId } = parseOrThrow(taskIdParamsSchema, request.params, "params");
    const input = parseOrThrow(startQaInputSchema, request.body ?? {}, "body");
    const execution = await qa.start(taskId, input, context(request));
    request.log.info(
      { taskId, agentRunId: execution.agentRunId, qaLoopId: execution.qaLoopId },
      "qa run started",
    );
    return reply.code(202).send(execution);
  });

  app.get("/tasks/:taskId/defects", async (request) => {
    const { taskId } = parseOrThrow(taskIdParamsSchema, request.params, "params");
    await requireTask(taskId);
    return { items: await qa.listDefects({ sourceTaskId: taskId }) };
  });

  app.get("/projects/:projectId/defects", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { status } = parseOrThrow(listDefectsQuerySchema, request.query, "query");
    if (!(await projects.getById(projectId))) throw notFound("Project not found");
    return { items: await qa.listDefects({ projectId, ...(status ? { status } : {}) }) };
  });

  app.get("/defects/:defectId", async (request) => {
    const { defectId } = parseOrThrow(defectIdParamsSchema, request.params, "params");
    const defect = await qa.getDefect(defectId);
    if (!defect) throw notFound("Defect not found");
    return defect;
  });

  app.get("/tasks/:taskId/qa-loops", async (request) => {
    const { taskId } = parseOrThrow(taskIdParamsSchema, request.params, "params");
    await requireTask(taskId);
    return { items: await qa.listLoops(taskId) };
  });

  app.get("/qa-loops/:qaLoopId", async (request) => {
    const { qaLoopId } = parseOrThrow(qaLoopIdParamsSchema, request.params, "params");
    const loop = await qa.getLoop(qaLoopId);
    if (!loop) throw notFound("QA loop not found");
    return loop;
  });

  app.post("/qa-loops/:qaLoopId/cancel", async (request) => {
    const { qaLoopId } = parseOrThrow(qaLoopIdParamsSchema, request.params, "params");
    return qa.cancelLoop(qaLoopId, context(request));
  });

  app.get("/tasks/:taskId/artifacts", async (request) => {
    const { taskId } = parseOrThrow(taskIdParamsSchema, request.params, "params");
    await requireTask(taskId);
    return { items: await qa.listArtifacts({ taskId }) };
  });

  app.get("/artifacts/:artifactId", async (request) => {
    const { artifactId } = parseOrThrow(artifactIdParamsSchema, request.params, "params");
    const found = await qa.getArtifact(artifactId);
    if (!found) throw notFound("Artifact not found");
    return found.artifact;
  });

  /** Raw evidence. Never rendered inline as HTML; traces download as files. */
  app.get("/artifacts/:artifactId/content", async (request, reply) => {
    const { artifactId } = parseOrThrow(artifactIdParamsSchema, request.params, "params");
    const found = await qa.getArtifact(artifactId);
    if (!found) throw notFound("Artifact not found");
    const { artifact } = found;
    const inline = artifact.contentType === "image/png";
    return reply
      .header("content-type", inline ? "image/png" : "application/octet-stream")
      .header("x-content-type-options", "nosniff")
      .header(
        "content-disposition",
        `${inline ? "inline" : "attachment"}; filename="${artifact.name.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
      )
      .send(await found.content());
  });
}
