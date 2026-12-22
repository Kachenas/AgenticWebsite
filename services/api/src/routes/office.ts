import {
  agentKeyParamsSchema,
  approvalStatusSchema,
  listEventsQuerySchema,
  projectIdParamsSchema,
} from "@atlas/contracts";
import type { ProjectRepository } from "@atlas/database";
import type { QaService } from "@atlas/orchestrator";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { notFound, parseOrThrow } from "../errors.js";
import type { WorkflowQueries } from "../workflows/queries.js";

export interface OfficeRouteOptions {
  queries: WorkflowQueries;
  projects: ProjectRepository;
  qa?: QaService;
}

const approvalsQuerySchema = z.strictObject({
  status: approvalStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
const runsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Read models for the office dashboard (Phase 7): inbox, agent activity, timeline, evidence. */
export function registerOfficeRoutes(app: FastifyInstance, options: OfficeRouteOptions): void {
  const { queries, projects } = options;

  /** Approval inbox across projects. */
  app.get("/approvals", async (request) => {
    const { status, limit } = parseOrThrow(approvalsQuerySchema, request.query, "query");
    return { items: await queries.listAllApprovals(status, limit) };
  });

  /** An agent's recent runs (its current status is its latest non-terminal run). */
  app.get("/agents/:agentKey/runs", async (request) => {
    const { agentKey } = parseOrThrow(agentKeyParamsSchema, request.params, "params");
    const { limit } = parseOrThrow(runsQuerySchema, request.query, "query");
    return { items: await queries.listRunsForAgent(agentKey, limit) };
  });

  /** Project timeline: the same envelopes the realtime gateway pushes, newest first. */
  app.get("/projects/:projectId/events", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { limit } = parseOrThrow(listEventsQuerySchema, request.query, "query");
    if (!(await projects.getById(projectId))) throw notFound("Project not found");
    return { items: await queries.listProjectEvents(projectId, limit) };
  });

  const { qa } = options;
  if (qa) {
    app.get("/projects/:projectId/artifacts", async (request) => {
      const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
      if (!(await projects.getById(projectId))) throw notFound("Project not found");
      return { items: await qa.listArtifacts({ projectId }) };
    });
  }
}
