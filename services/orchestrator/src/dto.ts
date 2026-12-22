import {
  EMPTY_WORKFLOW_SUMMARY,
  developerRunInputSchema,
  qaRunInputSchema,
  pendingActionSchema,
  planningRunInputSchema,
  workflowErrorSchema,
  workflowSummarySchema,
  type AgentRun,
  type AgentRunError,
  type Approval,
  type DocumentMetadata,
  type WorkflowEvent,
  type WorkflowRun,
} from "@atlas/contracts";
import {
  EMPTY_USAGE,
  listDocumentsForRuns,
  usageTotalsForRuns,
  type AgentRunRow,
  type ApprovalRow,
  type DbExecutor,
  type DocumentRow,
  type WorkflowEventRow,
  type WorkflowRunRow,
} from "@atlas/database";

/** Row → API DTO mappers. Stored JSON is re-validated so malformed rows never leak out. */

export function toDocumentMetadata(row: DocumentRow): DocumentMetadata {
  return {
    id: row.id,
    projectId: row.projectId,
    type: row.type,
    title: row.title,
    version: row.version,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    agentRunId: row.agentRunId,
    createdBy: { type: row.createdByType, id: row.createdById },
    createdAt: row.createdAt.toISOString(),
  };
}

export async function toAgentRunDtos(
  executor: DbExecutor,
  runs: (AgentRunRow & { agentKey: string })[],
): Promise<AgentRun[]> {
  const ids = runs.map((r) => r.id);
  const [usage, docs] = await Promise.all([
    usageTotalsForRuns(executor, ids),
    listDocumentsForRuns(executor, ids),
  ]);
  return runs.map((run) => {
    // Inputs are re-validated per agent kind; an unrecognised input falls back to an empty brief.
    const input =
      [planningRunInputSchema, developerRunInputSchema, qaRunInputSchema]
        .map((schema) => schema.safeParse(run.input))
        .find((parsed) => parsed.success)?.data ?? null;
    return {
      id: run.id,
      projectId: run.projectId,
      agentKey: run.agentKey,
      taskId: run.taskId,
      status: run.status,
      outcome: run.outcome,
      provider: run.provider,
      model: run.model,
      promptVersion: run.promptVersion,
      correlationId: run.correlationId,
      input: input ?? {
        briefDocumentId: "00000000-0000-0000-0000-000000000000",
        clarificationRounds: [],
      },
      outputDocumentIds: docs.filter((d) => d.agentRunId === run.id).map((d) => d.id),
      error: run.error
        ? {
            failureClass: run.error.failureClass as AgentRunError["failureClass"],
            code: run.error.code,
            message: run.error.message,
            retryable: run.error.retryable,
          }
        : null,
      usage: usage.get(run.id) ?? EMPTY_USAGE,
      createdAt: run.createdAt.toISOString(),
      startedAt: run.startedAt?.toISOString() ?? null,
      endedAt: run.endedAt?.toISOString() ?? null,
    };
  });
}

export function toWorkflowDto(row: WorkflowRunRow): WorkflowRun {
  const summary = workflowSummarySchema.safeParse({ ...EMPTY_WORKFLOW_SUMMARY, ...row.summary });
  const pending = row.pendingAction ? pendingActionSchema.safeParse(row.pendingAction) : null;
  const error = row.error ? workflowErrorSchema.safeParse(row.error) : null;
  return {
    id: row.id,
    projectId: row.projectId,
    graphName: row.graphName,
    graphVersion: row.graphVersion,
    threadId: row.threadId,
    status: row.status,
    currentPhase: row.currentPhase,
    outcome: row.outcome,
    pendingAction: pending?.success ? pending.data : null,
    pauseRequested: row.pauseRequested,
    summary: summary.success ? summary.data : EMPTY_WORKFLOW_SUMMARY,
    error: error?.success ? error.data : null,
    correlationId: row.correlationId,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toWorkflowEventDto(row: WorkflowEventRow): WorkflowEvent {
  return {
    id: row.id,
    projectId: row.projectId,
    workflowRunId: row.workflowRunId,
    eventType: row.eventType,
    payload: row.payload,
    actor: { type: row.actorType, id: row.actorId },
    correlationId: row.correlationId,
    occurredAt: row.occurredAt.toISOString(),
  };
}

export function toApprovalDto(row: ApprovalRow): Approval {
  return {
    id: row.id,
    projectId: row.projectId,
    workflowRunId: row.workflowRunId,
    actionType: row.actionType,
    targetRef: row.targetRef,
    context: row.context,
    status: row.status,
    requestedBy: { type: row.requestedByType, id: row.requestedById },
    reviewedBy:
      row.reviewedByType && row.reviewedById
        ? { type: row.reviewedByType, id: row.reviewedById }
        : null,
    decisionNote: row.decisionNote,
    createdAt: row.createdAt.toISOString(),
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
  };
}
