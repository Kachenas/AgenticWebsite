import {
  agentRunSchema,
  agentSummarySchema,
  approvalSchema,
  artifactSchema,
  atlasEventSchema,
  defectSchema,
  deliveryDetailSchema,
  deliverySchema,
  documentMetadataSchema,
  documentWithContentSchema,
  evaluationRunDetailSchema,
  evaluationRunSchema,
  monitoringOverviewSchema,
  projectBudgetSchema,
  projectTemplateSchema,
  scaffoldRecordSchema,
  templateSummarySchema,
  taskTraceSchema,
  traceSchema,
  projectSchema,
  qaExecutionSchema,
  qaLoopSchema,
  sessionSchema,
  taskEventSchema,
  taskExecutionSchema,
  taskSchema,
  toolCallSchema,
  workerSchema,
  workflowRunSchema,
  workspaceDetailSchema,
  workspaceSchema,
  type ApprovalDecision,
  type ApprovalStatus,
} from "@atlas/contracts";
import { z } from "zod";

import { request } from "./client.js";

const list = async <T>(path: string, schema: z.ZodType<T>): Promise<T[]> =>
  (await request("GET", path, z.object({ items: z.array(schema) }))).items;

/** Typed API surface used by the office. Every response is validated. */
export const api = {
  // Session (ADR-011)
  signIn: (token: string) => request("POST", "/auth/session", sessionSchema, { token }),
  session: () => request("GET", "/auth/session", sessionSchema),
  signOut: () => request("DELETE", "/auth/session", null),

  // Projects and planning
  projects: () => list("/projects?limit=100", projectSchema),
  project: (id: string) => request("GET", `/projects/${id}`, projectSchema),
  createProject: (name: string, description?: string) =>
    request("POST", "/projects", projectSchema, description ? { name, description } : { name }),
  workflows: (projectId: string) => list(`/projects/${projectId}/workflows`, workflowRunSchema),
  workflow: (id: string) => request("GET", `/workflows/${id}`, workflowRunSchema),
  startWorkflow: (projectId: string, brief: string) =>
    request("POST", `/projects/${projectId}/workflows`, workflowRunSchema, { brief }),
  answerClarifications: (workflowId: string, answers: { questionId: string; answer: string }[]) =>
    request("POST", `/workflows/${workflowId}/clarifications`, workflowRunSchema, { answers }),
  retryWorkflow: (workflowId: string) =>
    request("POST", `/workflows/${workflowId}/retry`, workflowRunSchema),
  pauseWorkflow: (workflowId: string) =>
    request("POST", `/workflows/${workflowId}/pause`, workflowRunSchema),
  resumeWorkflow: (workflowId: string) =>
    request("POST", `/workflows/${workflowId}/resume`, workflowRunSchema),
  cancelWorkflow: (workflowId: string) =>
    request("POST", `/workflows/${workflowId}/cancel`, workflowRunSchema),
  document: (id: string) => request("GET", `/documents/${id}`, documentWithContentSchema),
  documents: (projectId: string) =>
    list(`/projects/${projectId}/documents`, documentMetadataSchema),

  // Approvals
  approvals: (status?: ApprovalStatus) =>
    list(`/approvals${status ? `?status=${status}` : ""}`, approvalSchema),
  decide: (approvalId: string, decision: ApprovalDecision, comment?: string) =>
    request(
      "POST",
      `/approvals/${approvalId}/decision`,
      workflowRunSchema,
      comment ? { decision, comment } : { decision },
    ),

  // Tasks, execution, QA
  tasks: (projectId: string) => list(`/projects/${projectId}/tasks`, taskSchema),
  task: (id: string) => request("GET", `/tasks/${id}`, taskSchema),
  taskEvents: (id: string) => list(`/tasks/${id}/events`, taskEventSchema),
  execute: (taskId: string) => request("POST", `/tasks/${taskId}/execute`, taskExecutionSchema),
  verify: (taskId: string, autoFix: boolean) =>
    request("POST", `/tasks/${taskId}/qa`, qaExecutionSchema, { autoFix }),
  cancelRun: (runId: string) =>
    request(
      "POST",
      `/agent-runs/${runId}/cancel`,
      z.object({ agentRunId: z.string(), status: z.string() }),
    ),
  defects: (taskId: string) => list(`/tasks/${taskId}/defects`, defectSchema),
  qaLoops: (taskId: string) => list(`/tasks/${taskId}/qa-loops`, qaLoopSchema),
  cancelQaLoop: (loopId: string) => request("POST", `/qa-loops/${loopId}/cancel`, qaLoopSchema),
  artifacts: (projectId: string) => list(`/projects/${projectId}/artifacts`, artifactSchema),
  artifactUrl: (id: string) => `/api/artifacts/${id}/content`,

  // Agents and activity
  agents: () => list("/agents", agentSummarySchema),
  agentRuns: (agentKey: string) => list(`/agents/${agentKey}/runs?limit=20`, agentRunSchema),
  projectRuns: (projectId: string) => list(`/projects/${projectId}/agent-runs`, agentRunSchema),
  run: (id: string) => request("GET", `/agent-runs/${id}`, agentRunSchema),
  toolCalls: (runId: string) => list(`/agent-runs/${runId}/tool-calls`, toolCallSchema),
  events: (projectId: string) => list(`/projects/${projectId}/events?limit=200`, atlasEventSchema),

  // Monitoring, budgets, traces, evaluations (Phase 9, ADR-014)
  monitoring: (windowHours = 24) =>
    request(
      "GET",
      `/monitoring/overview?windowHours=${String(windowHours)}`,
      monitoringOverviewSchema,
    ),
  budget: (projectId: string) =>
    request("GET", `/projects/${projectId}/budget`, projectBudgetSchema),
  setBudget: (projectId: string, limitUsd: number | null) =>
    request("PUT", `/projects/${projectId}/budget`, projectBudgetSchema, { limitUsd }),
  trace: (traceId: string) => request("GET", `/traces/${traceId}`, traceSchema),
  taskTrace: (taskId: string) => request("GET", `/tasks/${taskId}/trace`, taskTraceSchema),
  evaluations: () => list("/evaluations?limit=50", evaluationRunSchema),
  evaluation: (id: string) => request("GET", `/evaluations/${id}`, evaluationRunDetailSchema),

  // Website factory: templates, scaffolds, deliveries (Phase 10, ADR-015)
  templates: () => list("/templates", templateSummarySchema),
  projectTemplate: (projectId: string) =>
    request("GET", `/projects/${projectId}/template`, projectTemplateSchema),
  scaffold: (projectId: string) =>
    request("POST", `/projects/${projectId}/scaffold`, scaffoldRecordSchema, { runChecks: true }),
  deliveries: (projectId: string) => list(`/projects/${projectId}/deliveries`, deliverySchema),
  createDelivery: (projectId: string, taskId?: string) =>
    request("POST", `/projects/${projectId}/deliveries`, deliverySchema, taskId ? { taskId } : {}),
  delivery: (id: string) => request("GET", `/deliveries/${id}`, deliveryDetailSchema),

  // Workspaces (ADR-009, ADR-016). Destroy removes the container; purge deletes the files and
  // is owner-only, typed-confirmation, and irreversible.
  workspaces: (projectId: string) => list(`/projects/${projectId}/workspaces`, workspaceSchema),
  workspace: (id: string) => request("GET", `/workspaces/${id}`, workspaceDetailSchema),
  destroyWorkspace: (id: string) => request("POST", `/workspaces/${id}/destroy`, workspaceSchema),
  purgeWorkspace: (id: string, confirm: string) =>
    request("POST", `/workspaces/${id}/purge`, workspaceSchema, { confirm }),

  // Execution workers (ADR-017). `queue` is null when work runs inline in the API.
  workers: () =>
    request(
      "GET",
      "/workers",
      z.object({
        items: z.array(workerSchema),
        queue: z.record(z.string(), z.record(z.string(), z.number())).nullable(),
      }),
    ),
  setWorkerStatus: (id: string, status: "active" | "disabled") =>
    request("PUT", `/workers/${encodeURIComponent(id)}/status`, workerSchema, { status }),
};
