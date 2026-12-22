import { z } from "zod";

import { agentRunErrorSchema, submitClarificationsInputSchema } from "./planning.js";
import {
  actorTypeSchema,
  approvalStatusSchema,
  workflowPhaseSchema,
  workflowRunStatusSchema,
} from "./statuses.js";

/** Graph identity for the Phase 3 planning workflow (ADR-007). */
export const PROJECT_PLANNING_GRAPH = "project-planning";
export const PROJECT_PLANNING_GRAPH_VERSION = "1";

export const WORKFLOW_OUTCOMES = ["approved", "rejected"] as const;
export const workflowOutcomeSchema = z.enum(WORKFLOW_OUTCOMES);
export type WorkflowOutcome = z.infer<typeof workflowOutcomeSchema>;

/** Statuses in which a workflow still holds resources and blocks a new workflow for the project. */
export const ACTIVE_WORKFLOW_STATUSES = ["running", "waiting", "paused"] as const;

/**
 * What a waiting/paused workflow needs from a human. Mirrors the LangGraph interrupt value and is
 * persisted on `workflow_runs.pending_action` for querying.
 */
export const pendingActionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("clarification"),
    agentRunId: z.uuid(),
    requestDocumentId: z.uuid(),
  }),
  z.strictObject({
    type: z.literal("approval"),
    approvalId: z.uuid(),
    requirementsDocumentId: z.uuid(),
    planDocumentId: z.uuid(),
  }),
  z.strictObject({
    type: z.literal("retry"),
    agentRunId: z.uuid().nullable(),
    error: agentRunErrorSchema,
  }),
  z.strictObject({ type: z.literal("paused") }),
]);
export type PendingAction = z.infer<typeof pendingActionSchema>;

export const workflowSummarySchema = z.strictObject({
  briefDocumentId: z.uuid().nullable(),
  latestAgentRunId: z.uuid().nullable(),
  requirementsDocumentId: z.uuid().nullable(),
  planDocumentId: z.uuid().nullable(),
  approvalId: z.uuid().nullable(),
  clarificationRounds: z.number().int().nonnegative(),
  revisions: z.number().int().nonnegative(),
});
export type WorkflowSummary = z.infer<typeof workflowSummarySchema>;

export const EMPTY_WORKFLOW_SUMMARY: WorkflowSummary = {
  briefDocumentId: null,
  latestAgentRunId: null,
  requirementsDocumentId: null,
  planDocumentId: null,
  approvalId: null,
  clarificationRounds: 0,
  revisions: 0,
};

export const workflowErrorSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
});

export const workflowRunSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  graphName: z.string(),
  graphVersion: z.string().nullable(),
  threadId: z.string(),
  status: workflowRunStatusSchema,
  currentPhase: workflowPhaseSchema,
  outcome: workflowOutcomeSchema.nullable(),
  pendingAction: pendingActionSchema.nullable(),
  pauseRequested: z.boolean(),
  summary: workflowSummarySchema,
  error: workflowErrorSchema.nullable(),
  correlationId: z.string().nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type WorkflowRun = z.infer<typeof workflowRunSchema>;

export const WORKFLOW_EVENT_TYPES = [
  "workflow.started",
  "workflow.phase_changed",
  "workflow.waiting",
  "workflow.resumed",
  "workflow.pause_requested",
  "workflow.paused",
  "workflow.cancelled",
  "workflow.completed",
  "workflow.failed",
  "workflow.recovered",
  "approval.requested",
  "approval.approved",
  "approval.rejected",
  "approval.revision_requested",
  "clarification.answered",
  "tasks.created",
] as const;
export const workflowEventTypeSchema = z.enum(WORKFLOW_EVENT_TYPES);
export type WorkflowEventType = z.infer<typeof workflowEventTypeSchema>;

export const workflowEventSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  workflowRunId: z.uuid(),
  eventType: workflowEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  actor: z.strictObject({ type: actorTypeSchema, id: z.string() }),
  correlationId: z.string().nullable(),
  occurredAt: z.iso.datetime({ offset: true }),
});
export type WorkflowEvent = z.infer<typeof workflowEventSchema>;

export const approvalSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  workflowRunId: z.uuid().nullable(),
  actionType: z.string(),
  targetRef: z.string(),
  context: z.record(z.string(), z.unknown()),
  status: approvalStatusSchema,
  requestedBy: z.strictObject({ type: actorTypeSchema, id: z.string() }),
  reviewedBy: z.strictObject({ type: actorTypeSchema, id: z.string() }).nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  reviewedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type Approval = z.infer<typeof approvalSchema>;

export const APPROVAL_DECISIONS = ["approve", "reject", "request_revision"] as const;
export const approvalDecisionSchema = z.enum(APPROVAL_DECISIONS);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export const DECISION_COMMENT_MAX_LENGTH = 4_000;

/** `POST /approvals/:approvalId/decision`. A comment is required to request a revision. */
export const approvalDecisionInputSchema = z
  .strictObject({
    decision: approvalDecisionSchema,
    comment: z.string().trim().min(1).max(DECISION_COMMENT_MAX_LENGTH).optional(),
  })
  .refine((v) => v.decision !== "request_revision" || v.comment !== undefined, {
    error: "a comment describing the requested changes is required",
    path: ["comment"],
  });
export type ApprovalDecisionInput = z.infer<typeof approvalDecisionInputSchema>;

/** `POST /projects/:projectId/workflows` */
export const startWorkflowInputSchema = z.strictObject({
  brief: z.string().trim().min(20).max(20_000),
});

/** `POST /workflows/:workflowId/clarifications` */
export const workflowClarificationsInputSchema = submitClarificationsInputSchema;

export const workflowIdParamsSchema = z.strictObject({ workflowId: z.uuid() });
export const approvalIdParamsSchema = z.strictObject({ approvalId: z.uuid() });
export const listApprovalsQuerySchema = z.strictObject({
  status: approvalStatusSchema.optional(),
});
