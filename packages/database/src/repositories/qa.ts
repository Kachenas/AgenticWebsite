import type { DefectStatus, QaLoopStatus } from "@atlas/contracts";
import { and, asc, desc, eq, inArray } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { artifacts, defects, qaLoops } from "../schema/index.js";

export type DefectRow = typeof defects.$inferSelect;
export type DefectInsert = typeof defects.$inferInsert;
export type QaLoopRow = typeof qaLoops.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
export type ArtifactInsert = typeof artifacts.$inferInsert;

// ------------------------------------------------------------------ defects

export async function insertDefect(executor: DbExecutor, row: DefectInsert): Promise<DefectRow> {
  const [created] = await executor.insert(defects).values(row).returning();
  if (!created) throw new Error("defect insert returned no row");
  return created;
}

export async function getDefect(executor: DbExecutor, id: string): Promise<DefectRow | null> {
  const [row] = await executor.select().from(defects).where(eq(defects.id, id)).limit(1);
  return row ?? null;
}

export async function getDefectByTask(
  executor: DbExecutor,
  defectTaskId: string,
): Promise<DefectRow | null> {
  const [row] = await executor
    .select()
    .from(defects)
    .where(eq(defects.defectTaskId, defectTaskId))
    .limit(1);
  return row ?? null;
}

export async function listDefects(
  executor: DbExecutor,
  filter: { sourceTaskId?: string; projectId?: string; statuses?: readonly DefectStatus[] },
): Promise<DefectRow[]> {
  const conditions = [
    filter.sourceTaskId ? eq(defects.sourceTaskId, filter.sourceTaskId) : undefined,
    filter.projectId ? eq(defects.projectId, filter.projectId) : undefined,
    filter.statuses ? inArray(defects.status, [...filter.statuses]) : undefined,
  ].filter((c) => c !== undefined);
  return executor
    .select()
    .from(defects)
    .where(and(...conditions))
    .orderBy(asc(defects.createdAt), asc(defects.testCaseKey));
}

export type DefectPatch = Partial<
  Pick<DefectRow, "status" | "fixAttempts" | "lastCheckedRunId" | "actual" | "evidence">
>;

export async function updateDefect(
  executor: DbExecutor,
  id: string,
  patch: DefectPatch,
): Promise<DefectRow | null> {
  const [row] = await executor.update(defects).set(patch).where(eq(defects.id, id)).returning();
  return row ?? null;
}

// ------------------------------------------------------------------ QA loops

export async function insertQaLoop(
  executor: DbExecutor,
  row: typeof qaLoops.$inferInsert,
): Promise<QaLoopRow> {
  const [created] = await executor.insert(qaLoops).values(row).returning();
  if (!created) throw new Error("qa loop insert returned no row");
  return created;
}

export async function getQaLoop(
  executor: DbExecutor,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<QaLoopRow | null> {
  const query = executor.select().from(qaLoops).where(eq(qaLoops.id, id));
  const [row] = options.forUpdate ? await query.for("update") : await query.limit(1);
  return row ?? null;
}

export async function getActiveQaLoop(
  executor: DbExecutor,
  taskId: string,
): Promise<QaLoopRow | null> {
  const [row] = await executor
    .select()
    .from(qaLoops)
    .where(and(eq(qaLoops.taskId, taskId), eq(qaLoops.status, "active")))
    .limit(1);
  return row ?? null;
}

export async function listQaLoops(
  executor: DbExecutor,
  filter: { taskId?: string; statuses?: readonly QaLoopStatus[] },
): Promise<QaLoopRow[]> {
  const conditions = [
    filter.taskId ? eq(qaLoops.taskId, filter.taskId) : undefined,
    filter.statuses ? inArray(qaLoops.status, [...filter.statuses]) : undefined,
  ].filter((c) => c !== undefined);
  return executor
    .select()
    .from(qaLoops)
    .where(and(...conditions))
    .orderBy(desc(qaLoops.createdAt));
}

export type QaLoopPatch = Partial<
  Pick<QaLoopRow, "status" | "qaRuns" | "escalationReason" | "endedAt">
>;

/** Update only while the loop is in one of `from` (optimistic guard). */
export async function updateQaLoop(
  executor: DbExecutor,
  id: string,
  from: readonly QaLoopStatus[],
  patch: QaLoopPatch,
): Promise<QaLoopRow | null> {
  const [row] = await executor
    .update(qaLoops)
    .set(patch)
    .where(and(eq(qaLoops.id, id), inArray(qaLoops.status, [...from])))
    .returning();
  return row ?? null;
}

// ------------------------------------------------------------------ artifacts

export async function insertArtifacts(
  executor: DbExecutor,
  rows: readonly ArtifactInsert[],
): Promise<ArtifactRow[]> {
  if (rows.length === 0) return [];
  return executor
    .insert(artifacts)
    .values([...rows])
    .returning();
}

export async function getArtifact(executor: DbExecutor, id: string): Promise<ArtifactRow | null> {
  const [row] = await executor.select().from(artifacts).where(eq(artifacts.id, id)).limit(1);
  return row ?? null;
}

export async function listArtifacts(
  executor: DbExecutor,
  filter: { projectId?: string; taskId?: string },
): Promise<ArtifactRow[]> {
  const conditions = [
    filter.projectId ? eq(artifacts.projectId, filter.projectId) : undefined,
    filter.taskId ? eq(artifacts.taskId, filter.taskId) : undefined,
  ].filter((c) => c !== undefined);
  return executor
    .select()
    .from(artifacts)
    .where(and(...conditions))
    .orderBy(asc(artifacts.createdAt));
}
