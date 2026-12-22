import {
  agentRunIdParamsSchema,
  approvalDecisionInputSchema,
  approvalIdParamsSchema,
  documentIdParamsSchema,
  listApprovalsQuerySchema,
  listDocumentsQuerySchema,
  listProjectsQuerySchema,
  projectIdParamsSchema,
  startWorkflowInputSchema,
  workflowClarificationsInputSchema,
  workflowIdParamsSchema,
} from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import type { WorkflowEngine } from "@atlas/orchestrator";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { requireRole } from "../auth.js";
import { notFound, parseOrThrow } from "../errors.js";
import type { WorkflowQueries } from "../workflows/queries.js";

export interface WorkflowRouteOptions {
  engine: WorkflowEngine;
  queries: WorkflowQueries;
  projects: ProjectRepository;
  resolveActor: (request: FastifyRequest) => Actor;
}

/**
 * Planning workflow API (ADR-007). Commands return 202 when they start or resume execution;
 * clients poll `GET /workflows/:id` (realtime events arrive in Phase 7).
 */
export function registerWorkflowRoutes(app: FastifyInstance, options: WorkflowRouteOptions): void {
  const { engine, queries, projects } = options;
  const context = (request: FastifyRequest) => ({
    actor: options.resolveActor(request),
    correlationId: request.correlationId,
  });
  const requireProject = async (projectId: string) => {
    if (!(await projects.getById(projectId))) throw notFound("Project not found");
  };
  const workflowId = (request: FastifyRequest) =>
    parseOrThrow(workflowIdParamsSchema, request.params, "params").workflowId;

  // ---------------------------------------------------------------- workflows

  app.post("/projects/:projectId/workflows", async (request, reply) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { brief } = parseOrThrow(startWorkflowInputSchema, request.body, "body");
    await requireProject(projectId);
    const workflow = await engine.start(projectId, brief, context(request));
    request.log.info({ projectId, workflowRunId: workflow.id }, "planning workflow started");
    return reply.code(202).header("location", `/workflows/${workflow.id}`).send(workflow);
  });

  app.get("/projects/:projectId/workflows", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { limit } = parseOrThrow(listProjectsQuerySchema, request.query, "query");
    await requireProject(projectId);
    return { items: await queries.listWorkflows(projectId, limit) };
  });

  app.get("/workflows/:workflowId", async (request) => {
    const workflow = await queries.getWorkflow(workflowId(request));
    if (!workflow) throw notFound("Workflow not found");
    return workflow;
  });

  app.get("/workflows/:workflowId/events", async (request) => {
    const id = workflowId(request);
    if (!(await queries.getWorkflow(id))) throw notFound("Workflow not found");
    return { items: await queries.listEvents(id) };
  });

  app.post("/workflows/:workflowId/clarifications", async (request, reply) => {
    const input = parseOrThrow(workflowClarificationsInputSchema, request.body, "body");
    const workflow = await engine.submitClarifications(
      workflowId(request),
      input,
      context(request),
    );
    return reply.code(202).send(workflow);
  });

  app.post("/workflows/:workflowId/retry", async (request, reply) => {
    return reply.code(202).send(await engine.retry(workflowId(request), context(request)));
  });

  app.post("/workflows/:workflowId/pause", async (request) => {
    return engine.pause(workflowId(request), context(request));
  });

  app.post("/workflows/:workflowId/resume", async (request, reply) => {
    return reply.code(202).send(await engine.resume(workflowId(request), context(request)));
  });

  app.post("/workflows/:workflowId/cancel", async (request) => {
    return engine.cancel(workflowId(request), context(request));
  });

  // ---------------------------------------------------------------- approvals

  app.get("/projects/:projectId/approvals", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { status } = parseOrThrow(listApprovalsQuerySchema, request.query, "query");
    await requireProject(projectId);
    return { items: await queries.listApprovals(projectId, status) };
  });

  app.get("/approvals/:approvalId", async (request) => {
    const { approvalId } = parseOrThrow(approvalIdParamsSchema, request.params, "params");
    const approval = await queries.getApproval(approvalId);
    if (!approval) throw notFound("Approval not found");
    return approval;
  });

  app.post("/approvals/:approvalId/decision", async (request, reply) => {
    // Server-side authorization: only the authenticated owner may decide (ADR-011).
    requireRole(request, "owner");
    const { approvalId } = parseOrThrow(approvalIdParamsSchema, request.params, "params");
    const { decision, comment } = parseOrThrow(approvalDecisionInputSchema, request.body, "body");
    const workflow = await engine.decide(approvalId, decision, comment ?? null, context(request));
    request.log.info({ approvalId, decision, workflowRunId: workflow.id }, "approval decided");
    return reply.code(202).send(workflow);
  });

  // ---------------------------------------------------------------- runs and documents

  app.get("/projects/:projectId/agent-runs", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { limit } = parseOrThrow(listProjectsQuerySchema, request.query, "query");
    await requireProject(projectId);
    return { items: await queries.listRuns(projectId, limit) };
  });

  app.get("/agent-runs/:runId", async (request) => {
    const { runId } = parseOrThrow(agentRunIdParamsSchema, request.params, "params");
    const run = await queries.getRun(runId);
    if (!run) throw notFound("Agent run not found");
    return run;
  });

  app.get("/projects/:projectId/documents", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { type } = parseOrThrow(listDocumentsQuerySchema, request.query, "query");
    await requireProject(projectId);
    return { items: await queries.listDocuments(projectId, type) };
  });

  app.get("/documents/:documentId", async (request) => {
    const { documentId } = parseOrThrow(documentIdParamsSchema, request.params, "params");
    const document = await queries.getDocument(documentId);
    if (!document) throw notFound("Document not found");
    return document;
  });
}
