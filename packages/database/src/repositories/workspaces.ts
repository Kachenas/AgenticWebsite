import { LIVE_WORKSPACE_STATUSES, type WorkspaceStatus } from "@atlas/contracts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { agentRuns, toolCalls, workspaces } from "../schema/index.js";

export type WorkspaceRow = typeof workspaces.$inferSelect;
export type WorkspaceInsert = typeof workspaces.$inferInsert;
export type ToolCallRow = typeof toolCalls.$inferSelect;
export type ToolCallInsert = typeof toolCalls.$inferInsert;

export const LIVE_WORKSPACE_STATUS_LIST: readonly WorkspaceStatus[] = LIVE_WORKSPACE_STATUSES;

/**
 * Insert a workspace. Fails with a unique violation on `workspaces_one_live_per_project_idx`
 * if the project already has a live workspace.
 */
export async function insertWorkspace(
  executor: DbExecutor,
  row: WorkspaceInsert,
): Promise<WorkspaceRow> {
  const [created] = await executor.insert(workspaces).values(row).returning();
  if (!created) throw new Error("workspace insert returned no row");
  return created;
}

export async function getWorkspace(executor: DbExecutor, id: string): Promise<WorkspaceRow | null> {
  const [row] = await executor.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
  return row ?? null;
}

export async function getWorkspaceForUpdate(
  executor: DbExecutor,
  id: string,
): Promise<WorkspaceRow | null> {
  const [row] = await executor.select().from(workspaces).where(eq(workspaces.id, id)).for("update");
  return row ?? null;
}

/** The project's live (provisioning, ready, or stopped) workspace, if any. */
export async function getLiveWorkspace(
  executor: DbExecutor,
  projectId: string,
): Promise<WorkspaceRow | null> {
  const [row] = await executor
    .select()
    .from(workspaces)
    .where(
      and(
        eq(workspaces.projectId, projectId),
        inArray(workspaces.status, [...LIVE_WORKSPACE_STATUS_LIST]),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function listWorkspaces(
  executor: DbExecutor,
  projectId: string,
): Promise<WorkspaceRow[]> {
  return executor
    .select()
    .from(workspaces)
    .where(eq(workspaces.projectId, projectId))
    .orderBy(desc(workspaces.createdAt), desc(workspaces.id));
}

export async function listWorkspacesByStatus(
  executor: DbExecutor,
  statuses: readonly WorkspaceStatus[],
): Promise<WorkspaceRow[]> {
  return executor
    .select()
    .from(workspaces)
    .where(inArray(workspaces.status, [...statuses]));
}

export type WorkspacePatch = Partial<
  Pick<WorkspaceRow, "status" | "externalId" | "image" | "lastError" | "destroyedAt">
>;

/** Update only if the workspace is in one of `from` (optimistic guard). */
export async function updateWorkspace(
  executor: DbExecutor,
  id: string,
  from: readonly WorkspaceStatus[],
  patch: WorkspacePatch,
): Promise<WorkspaceRow | null> {
  const [row] = await executor
    .update(workspaces)
    .set(patch)
    .where(and(eq(workspaces.id, id), inArray(workspaces.status, [...from])))
    .returning();
  return row ?? null;
}

// ------------------------------------------------------------------ tool calls

export async function recordToolCall(
  executor: DbExecutor,
  row: ToolCallInsert,
): Promise<ToolCallRow> {
  const [created] = await executor.insert(toolCalls).values(row).returning();
  if (!created) throw new Error("tool call insert returned no row");
  // A tool call is activity: it keeps the run from being reported as stalled (ADR-014).
  await executor
    .update(agentRuns)
    .set({ lastActivityAt: new Date() })
    .where(eq(agentRuns.id, row.agentRunId));
  return created;
}

export async function listToolCalls(
  executor: DbExecutor,
  agentRunId: string,
  limit = 500,
): Promise<ToolCallRow[]> {
  return executor
    .select()
    .from(toolCalls)
    .where(eq(toolCalls.agentRunId, agentRunId))
    .orderBy(asc(toolCalls.sequence))
    .limit(limit);
}

/** Tool calls an agent run has made so far that count towards its limit (allowed or not). */
export async function countToolCalls(executor: DbExecutor, agentRunId: string): Promise<number> {
  const [row] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(toolCalls)
    .where(eq(toolCalls.agentRunId, agentRunId));
  return row?.count ?? 0;
}
