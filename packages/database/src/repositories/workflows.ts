import { randomUUID } from "node:crypto";

import {
  ACTIVE_WORKFLOW_STATUSES,
  type ActorType,
  type ApprovalStatus,
  type WorkflowEventType,
  type WorkflowOutcome,
  type WorkflowPhase,
  type WorkflowRunStatus,
} from "@atlas/contracts";
import { and, asc, desc, eq, inArray } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { approvals, workflowEvents, workflowRuns } from "../schema/index.js";

export type WorkflowRunRow = typeof workflowRuns.$inferSelect;
export type WorkflowEventRow = typeof workflowEvents.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;

type Json = Record<string, unknown>;

// ------------------------------------------------------------------ workflow runs

export interface CreateWorkflowRunInput {
  id: string;
  projectId: string;
  graphName: string;
  graphVersion: string;
  threadId: string;
  correlationId: string;
  summary: Json;
  /** W3C traceparent of the starting request (ADR-014). */
  traceparent?: string | null;
}

/** Fails with a unique violation on `workflow_runs_one_active_per_project_idx` if one is active. */
export async function createWorkflowRun(
  executor: DbExecutor,
  input: CreateWorkflowRunInput,
): Promise<WorkflowRunRow> {
  const [row] = await executor
    .insert(workflowRuns)
    .values({ ...input, status: "running", currentPhase: "intake" })
    .returning();
  if (!row) throw new Error("workflow run insert returned no row");
  return row;
}

export async function getWorkflowRun(
  executor: DbExecutor,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<WorkflowRunRow | null> {
  const query = executor.select().from(workflowRuns).where(eq(workflowRuns.id, id)).limit(1);
  const [row] = await (options.forUpdate ? query.for("update") : query);
  return row ?? null;
}

export async function listWorkflowRuns(
  executor: DbExecutor,
  projectId: string,
  limit: number,
): Promise<WorkflowRunRow[]> {
  return executor
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.projectId, projectId))
    .orderBy(desc(workflowRuns.startedAt), desc(workflowRuns.id))
    .limit(limit);
}

export async function listWorkflowRunsByStatus(
  executor: DbExecutor,
  statuses: readonly WorkflowRunStatus[],
): Promise<WorkflowRunRow[]> {
  return executor
    .select()
    .from(workflowRuns)
    .where(inArray(workflowRuns.status, [...statuses]))
    .orderBy(asc(workflowRuns.startedAt));
}

export interface WorkflowRunPatch {
  status?: WorkflowRunStatus;
  currentPhase?: WorkflowPhase;
  outcome?: WorkflowOutcome | null;
  pendingAction?: Json | null;
  summary?: Json;
  pauseRequested?: boolean;
  error?: Json | null;
  endedAt?: Date | null;
}

/**
 * Update a workflow only while its status is one of `fromStatuses` (optimistic guard).
 * Returns the previous and updated rows, or null if the guard failed.
 */
export async function updateWorkflowRun(
  executor: DbExecutor,
  id: string,
  fromStatuses: readonly WorkflowRunStatus[],
  patch: WorkflowRunPatch,
): Promise<{ before: WorkflowRunRow; after: WorkflowRunRow } | null> {
  const before = await getWorkflowRun(executor, id, { forUpdate: true });
  if (!before || !fromStatuses.includes(before.status)) return null;
  const [after] = await executor
    .update(workflowRuns)
    .set(patch)
    .where(eq(workflowRuns.id, id))
    .returning();
  return after ? { before, after } : null;
}

export const ACTIVE_WORKFLOW_STATUS_LIST: readonly WorkflowRunStatus[] = ACTIVE_WORKFLOW_STATUSES;

// ------------------------------------------------------------------ events

export interface WorkflowEventInput {
  projectId: string;
  workflowRunId: string;
  eventType: WorkflowEventType;
  payload?: Json;
  actor: { type: ActorType; id: string };
  correlationId?: string | null;
}

export async function recordWorkflowEvent(
  executor: DbExecutor,
  event: WorkflowEventInput,
): Promise<void> {
  await executor.insert(workflowEvents).values({
    id: randomUUID(),
    projectId: event.projectId,
    workflowRunId: event.workflowRunId,
    eventType: event.eventType,
    payload: event.payload ?? {},
    actorType: event.actor.type,
    actorId: event.actor.id,
    correlationId: event.correlationId ?? null,
  });
}

export async function listWorkflowEvents(
  executor: DbExecutor,
  workflowRunId: string,
): Promise<WorkflowEventRow[]> {
  return executor
    .select()
    .from(workflowEvents)
    .where(eq(workflowEvents.workflowRunId, workflowRunId))
    .orderBy(asc(workflowEvents.sequence));
}

// ------------------------------------------------------------------ approvals

export interface CreateApprovalInput {
  projectId: string;
  workflowRunId: string;
  requestedBy: { type: ActorType; id: string };
  actionType: string;
  targetRef: string;
  context: Json;
}

export async function getPendingApprovalForWorkflow(
  executor: DbExecutor,
  workflowRunId: string,
): Promise<ApprovalRow | null> {
  const [row] = await executor
    .select()
    .from(approvals)
    .where(and(eq(approvals.workflowRunId, workflowRunId), eq(approvals.status, "pending")))
    .limit(1);
  return row ?? null;
}

/**
 * Return the workflow's pending approval for `targetRef`, creating it if none exists.
 * Idempotent, so a re-executed graph node never creates a duplicate request.
 */
export async function ensurePendingApproval(
  executor: DbExecutor,
  input: CreateApprovalInput,
): Promise<{ approval: ApprovalRow; created: boolean }> {
  const existing = await getPendingApprovalForWorkflow(executor, input.workflowRunId);
  if (existing?.targetRef === input.targetRef) return { approval: existing, created: false };
  if (existing) {
    throw new Error(
      `workflow ${input.workflowRunId} already has a pending approval for ${existing.targetRef}`,
    );
  }
  const [approval] = await executor
    .insert(approvals)
    .values({
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      requestedByType: input.requestedBy.type,
      requestedById: input.requestedBy.id,
      actionType: input.actionType,
      targetRef: input.targetRef,
      context: input.context,
      status: "pending",
    })
    .returning();
  if (!approval) throw new Error("approval insert returned no row");
  return { approval, created: true };
}

export async function getApproval(executor: DbExecutor, id: string): Promise<ApprovalRow | null> {
  const [row] = await executor.select().from(approvals).where(eq(approvals.id, id)).limit(1);
  return row ?? null;
}

/** Approvals across all projects, newest first (the office approval inbox). */
export async function listAllApprovals(
  executor: DbExecutor,
  status: ApprovalStatus | undefined,
  limit: number,
): Promise<ApprovalRow[]> {
  return executor
    .select()
    .from(approvals)
    .where(status ? eq(approvals.status, status) : undefined)
    .orderBy(desc(approvals.createdAt))
    .limit(limit);
}

export async function listApprovals(
  executor: DbExecutor,
  projectId: string,
  status?: ApprovalStatus,
): Promise<ApprovalRow[]> {
  return executor
    .select()
    .from(approvals)
    .where(
      status
        ? and(eq(approvals.projectId, projectId), eq(approvals.status, status))
        : eq(approvals.projectId, projectId),
    )
    .orderBy(desc(approvals.createdAt));
}

/**
 * Record a decision only if the approval is still pending. Returns null if it was already
 * decided or cancelled — the guard that makes duplicate decisions harmless.
 */
export async function decideApproval(
  executor: DbExecutor,
  id: string,
  decision: {
    status: Exclude<ApprovalStatus, "pending">;
    note: string | null;
    reviewer: { type: ActorType; id: string };
  },
): Promise<ApprovalRow | null> {
  const [row] = await executor
    .update(approvals)
    .set({
      status: decision.status,
      decisionNote: decision.note,
      reviewedByType: decision.reviewer.type,
      reviewedById: decision.reviewer.id,
      reviewedAt: new Date(),
    })
    .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
    .returning();
  return row ?? null;
}
