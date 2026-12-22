import { z } from "zod";

import { agentRoleKeySchema } from "./project-manager.js";
import { actorTypeSchema, taskStatusSchema, type TaskStatus } from "./statuses.js";

/**
 * Task lifecycle (Phase 4, ADR-008). Transitions not listed here are rejected.
 * `pending → ready` is normally made by the system when every dependency has completed.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ["ready", "blocked", "cancelled"],
  ready: ["in_progress", "blocked", "cancelled"],
  in_progress: ["in_review", "completed", "blocked", "failed", "cancelled"],
  in_review: ["completed", "in_progress", "failed", "cancelled"],
  blocked: ["ready", "pending", "cancelled"],
  failed: ["ready", "cancelled"],
  completed: [],
  cancelled: [],
};

export function isAllowedTaskTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export const TERMINAL_TASK_STATUSES = ["completed", "cancelled"] as const;

/** Evidence required to complete a task: one passing result per acceptance criterion. */
export const acceptanceResultSchema = z.strictObject({
  criterion: z.string().min(1),
  result: z.enum(["pass", "fail", "not_run"]),
  evidence: z.string().max(4_000).optional(),
});
export type AcceptanceResult = z.infer<typeof acceptanceResultSchema>;

export const completionEvidenceSchema = z.strictObject({
  acceptanceResults: z.array(acceptanceResultSchema).min(1),
  /** Document/artifact ids or URIs produced by the work. */
  deliverableRefs: z.array(z.string().max(512)).max(100).default([]),
  notes: z.string().max(4_000).optional(),
});
export type CompletionEvidence = z.infer<typeof completionEvidenceSchema>;

/** `POST /tasks/:taskId/transition` */
export const taskTransitionInputSchema = z.strictObject({
  to: taskStatusSchema,
  reason: z.string().trim().min(1).max(2_000).optional(),
  evidence: completionEvidenceSchema.optional(),
});
export type TaskTransitionInput = z.infer<typeof taskTransitionInputSchema>;

/** `PUT /tasks/:taskId/assignment` */
export const taskAssignmentInputSchema = z.strictObject({ agentKey: agentRoleKeySchema });

/** `POST /tasks/:taskId/dependencies` */
export const addTaskDependencyInputSchema = z.strictObject({ dependsOnTaskId: z.uuid() });

export const taskIdParamsSchema = z.strictObject({ taskId: z.uuid() });
export const taskDependencyParamsSchema = z.strictObject({
  taskId: z.uuid(),
  dependsOnTaskId: z.uuid(),
});
export const listTasksQuerySchema = z.strictObject({ status: taskStatusSchema.optional() });

/**
 * `work`: a task from the approved plan. `defect`: a fix requested by QA for a parent task's
 * failing test case (ADR-010); it is worked on the parent's branch.
 */
export const TASK_KINDS = ["work", "defect"] as const;
export const taskKindSchema = z.enum(TASK_KINDS);
export type TaskKind = z.infer<typeof taskKindSchema>;

export const taskSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  kind: taskKindSchema,
  parentTaskId: z.uuid().nullable(),
  workflowRunId: z.uuid().nullable(),
  sourceDocumentId: z.uuid().nullable(),
  planKey: z.string().nullable(),
  milestoneKey: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  status: taskStatusSchema,
  priority: z.number().int(),
  acceptanceCriteria: z.array(z.string()),
  owner: z.strictObject({ agentId: z.uuid(), agentKey: z.string() }).nullable(),
  dependsOn: z.array(z.uuid()),
  dependents: z.array(z.uuid()),
  completionEvidence: completionEvidenceSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type Task = z.infer<typeof taskSchema>;

export const TASK_EVENT_TYPES = [
  "task.created",
  "task.assigned",
  "task.status_changed",
  "task.dependency_added",
  "task.dependency_removed",
  "task.qa_completed",
  "task.defect_reported",
  "task.escalated",
] as const;
export const taskEventTypeSchema = z.enum(TASK_EVENT_TYPES);
export type TaskEventType = z.infer<typeof taskEventTypeSchema>;

export const taskEventSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid(),
  eventType: taskEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  actor: z.strictObject({ type: actorTypeSchema, id: z.string() }),
  correlationId: z.string().nullable(),
  occurredAt: z.iso.datetime({ offset: true }),
});
export type TaskEvent = z.infer<typeof taskEventSchema>;
