import type { AgentRegistry } from "@atlas/agents";
import {
  addTaskDependencyInputSchema,
  agentKeyParamsSchema,
  listTasksQuerySchema,
  projectIdParamsSchema,
  taskAssignmentInputSchema,
  taskDependencyParamsSchema,
  taskIdParamsSchema,
  taskTransitionInputSchema,
  type AgentSummary,
} from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import type { TaskService } from "@atlas/orchestrator";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { notFound, parseOrThrow } from "../errors.js";

export interface TaskRouteOptions {
  tasks: TaskService;
  registry: AgentRegistry;
  /** Registered agent ids by key (from startup registration). */
  agentIds: ReadonlyMap<string, string>;
  projects: ProjectRepository;
  resolveActor: (request: FastifyRequest) => Actor;
}

/** Task management, delegation, and the agent registry (Phase 4, ADR-008). */
export function registerTaskRoutes(app: FastifyInstance, options: TaskRouteOptions): void {
  const { tasks, projects } = options;
  const context = (request: FastifyRequest) => ({
    actor: options.resolveActor(request),
    correlationId: request.correlationId,
  });
  const taskId = (request: FastifyRequest) =>
    parseOrThrow(taskIdParamsSchema, request.params, "params").taskId;

  app.get("/projects/:projectId/tasks", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { status } = parseOrThrow(listTasksQuerySchema, request.query, "query");
    if (!(await projects.getById(projectId))) throw notFound("Project not found");
    return { items: await tasks.listTasks(projectId, status) };
  });

  app.get("/tasks/:taskId", async (request) => {
    const task = await tasks.getTask(taskId(request));
    if (!task) throw notFound("Task not found");
    return task;
  });

  app.get("/tasks/:taskId/events", async (request) => {
    const id = taskId(request);
    if (!(await tasks.getTask(id))) throw notFound("Task not found");
    return { items: await tasks.listEvents(id) };
  });

  app.post("/tasks/:taskId/transition", async (request) => {
    const input = parseOrThrow(taskTransitionInputSchema, request.body, "body");
    const task = await tasks.transition(taskId(request), input, context(request));
    request.log.info({ taskId: task.id, to: input.to }, "task transitioned");
    return task;
  });

  app.put("/tasks/:taskId/assignment", async (request) => {
    const { agentKey } = parseOrThrow(taskAssignmentInputSchema, request.body, "body");
    return tasks.assign(taskId(request), agentKey, context(request));
  });

  app.post("/tasks/:taskId/dependencies", async (request, reply) => {
    const { dependsOnTaskId } = parseOrThrow(addTaskDependencyInputSchema, request.body, "body");
    const task = await tasks.addDependency(taskId(request), dependsOnTaskId, context(request));
    return reply.code(201).send(task);
  });

  app.delete("/tasks/:taskId/dependencies/:dependsOnTaskId", async (request) => {
    const params = parseOrThrow(taskDependencyParamsSchema, request.params, "params");
    return tasks.removeDependency(params.taskId, params.dependsOnTaskId, context(request));
  });

  /** Preview the structured handoff the task's owner would receive (AGENTS.md §6). */
  app.get("/tasks/:taskId/handoff", async (request) => {
    return tasks.buildHandoff(taskId(request), request.correlationId);
  });

  // ---------------------------------------------------------------- agent registry

  const summary = (key: Parameters<AgentRegistry["get"]>[0]): AgentSummary => {
    const { systemInstructions: _omit, ...definition } = options.registry.get(key);
    return { ...definition, id: options.agentIds.get(key) ?? null };
  };

  app.get("/agents", () => ({ items: options.registry.list().map((d) => summary(d.key)) }));

  app.get("/agents/:agentKey", (request) => {
    const { agentKey } = parseOrThrow(agentKeyParamsSchema, request.params, "params");
    return summary(agentKey);
  });
}
