import { randomUUID } from "node:crypto";

import type { ActorType, TaskEventType, TaskStatus } from "@atlas/contracts";
import { and, asc, eq, inArray, or } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { agents, taskDependencies, taskEvents, tasks } from "../schema/index.js";

export type TaskRow = typeof tasks.$inferSelect;
export type TaskInsert = typeof tasks.$inferInsert;
export type TaskEventRow = typeof taskEvents.$inferSelect;
export type TaskRecord = TaskRow & { ownerKey: string | null };
export interface TaskEdge {
  taskId: string;
  dependsOnTaskId: string;
}

const withOwner = { task: tasks, ownerKey: agents.key } as const;

export async function insertTasks(executor: DbExecutor, rows: TaskInsert[]): Promise<TaskRow[]> {
  if (rows.length === 0) return [];
  return executor.insert(tasks).values(rows).returning();
}

export async function getTask(
  executor: DbExecutor,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<TaskRecord | null> {
  if (options.forUpdate) {
    // Lock the task row only (a join with FOR UPDATE would also lock the agent row).
    const [locked] = await executor.select().from(tasks).where(eq(tasks.id, id)).for("update");
    if (!locked) return null;
  }
  const [row] = await executor
    .select(withOwner)
    .from(tasks)
    .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
    .where(eq(tasks.id, id))
    .limit(1);
  return row ? { ...row.task, ownerKey: row.ownerKey } : null;
}

export async function listTasks(
  executor: DbExecutor,
  projectId: string,
  status?: TaskStatus,
): Promise<TaskRecord[]> {
  const rows = await executor
    .select(withOwner)
    .from(tasks)
    .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
    .where(
      status
        ? and(eq(tasks.projectId, projectId), eq(tasks.status, status))
        : eq(tasks.projectId, projectId),
    )
    .orderBy(asc(tasks.priority), asc(tasks.createdAt), asc(tasks.planKey));
  return rows.map((row) => ({ ...row.task, ownerKey: row.ownerKey }));
}

export async function listTasksForSource(
  executor: DbExecutor,
  sourceDocumentId: string,
): Promise<TaskRow[]> {
  return executor.select().from(tasks).where(eq(tasks.sourceDocumentId, sourceDocumentId));
}

export async function getTasksByIds(
  executor: DbExecutor,
  ids: readonly string[],
): Promise<TaskRow[]> {
  if (ids.length === 0) return [];
  return executor
    .select()
    .from(tasks)
    .where(inArray(tasks.id, [...ids]));
}

export interface TaskPatch {
  status?: TaskStatus;
  assignedAgentId?: string | null;
  completionEvidence?: Record<string, unknown> | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
}

/** Update a task only if its status is one of `fromStatuses` (optimistic guard). */
export async function updateTask(
  executor: DbExecutor,
  id: string,
  fromStatuses: readonly TaskStatus[],
  patch: TaskPatch,
): Promise<{ before: TaskRow; after: TaskRow } | null> {
  const [before] = await executor.select().from(tasks).where(eq(tasks.id, id)).for("update");
  if (!before || !fromStatuses.includes(before.status)) return null;
  const [after] = await executor.update(tasks).set(patch).where(eq(tasks.id, id)).returning();
  return after ? { before, after } : null;
}

// ------------------------------------------------------------------ dependencies

export async function insertDependencies(
  executor: DbExecutor,
  edges: readonly TaskEdge[],
): Promise<void> {
  if (edges.length === 0) return;
  await executor
    .insert(taskDependencies)
    .values([...edges])
    .onConflictDoNothing();
}

export async function deleteDependency(executor: DbExecutor, edge: TaskEdge): Promise<boolean> {
  const rows = await executor
    .delete(taskDependencies)
    .where(
      and(
        eq(taskDependencies.taskId, edge.taskId),
        eq(taskDependencies.dependsOnTaskId, edge.dependsOnTaskId),
      ),
    )
    .returning({ taskId: taskDependencies.taskId });
  return rows.length > 0;
}

/** All dependency edges between tasks of a project. */
export async function listProjectDependencies(
  executor: DbExecutor,
  projectId: string,
): Promise<TaskEdge[]> {
  return executor
    .select({ taskId: taskDependencies.taskId, dependsOnTaskId: taskDependencies.dependsOnTaskId })
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
    .where(eq(tasks.projectId, projectId));
}

/** Edges touching any of the given tasks (as dependent or dependency). */
export async function listDependenciesFor(
  executor: DbExecutor,
  taskIds: readonly string[],
): Promise<TaskEdge[]> {
  if (taskIds.length === 0) return [];
  return executor
    .select({ taskId: taskDependencies.taskId, dependsOnTaskId: taskDependencies.dependsOnTaskId })
    .from(taskDependencies)
    .where(
      or(
        inArray(taskDependencies.taskId, [...taskIds]),
        inArray(taskDependencies.dependsOnTaskId, [...taskIds]),
      ),
    );
}

// ------------------------------------------------------------------ events

export interface TaskEventInput {
  projectId: string;
  taskId: string;
  eventType: TaskEventType;
  payload?: Record<string, unknown>;
  actor: { type: ActorType; id: string };
  correlationId?: string | null;
}

export async function recordTaskEvents(
  executor: DbExecutor,
  events: readonly TaskEventInput[],
): Promise<void> {
  if (events.length === 0) return;
  await executor.insert(taskEvents).values(
    events.map((e) => ({
      id: randomUUID(),
      projectId: e.projectId,
      taskId: e.taskId,
      eventType: e.eventType,
      payload: e.payload ?? {},
      actorType: e.actor.type,
      actorId: e.actor.id,
      correlationId: e.correlationId ?? null,
    })),
  );
}

export async function listTaskEvents(
  executor: DbExecutor,
  taskId: string,
): Promise<TaskEventRow[]> {
  return executor
    .select()
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .orderBy(asc(taskEvents.sequence));
}

/** Map of agent key → agent id for registered agents. */
export async function agentIdsByKey(
  executor: DbExecutor,
): Promise<Map<string, { id: string; enabled: boolean }>> {
  const rows = await executor
    .select({ id: agents.id, key: agents.key, enabled: agents.enabled })
    .from(agents);
  return new Map(rows.map((r) => [r.key, { id: r.id, enabled: r.enabled }]));
}
