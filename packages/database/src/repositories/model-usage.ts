import { eq, inArray, sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { modelUsage } from "../schema/index.js";

export type ModelUsageInsert = typeof modelUsage.$inferInsert;

export async function recordModelUsage(
  executor: DbExecutor,
  rows: readonly ModelUsageInsert[],
): Promise<void> {
  if (rows.length === 0) return;
  await executor.insert(modelUsage).values([...rows]);
}

export interface RunUsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Null if any call has no price estimate. */
  estimatedCostUsd: number | null;
}

export const EMPTY_USAGE: RunUsageTotals = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estimatedCostUsd: 0,
};

export async function usageTotalsForRuns(
  executor: DbExecutor,
  runIds: readonly string[],
): Promise<Map<string, RunUsageTotals>> {
  const totals = new Map<string, RunUsageTotals>();
  if (runIds.length === 0) return totals;

  const rows = await executor
    .select({
      runId: modelUsage.agentRunId,
      calls: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${modelUsage.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${modelUsage.outputTokens}), 0)::int`,
      cacheReadTokens: sql<number>`coalesce(sum(${modelUsage.cachedTokens}), 0)::int`,
      cacheWriteTokens: sql<number>`coalesce(sum(${modelUsage.cacheWriteTokens}), 0)::int`,
      unpriced: sql<number>`count(*) filter (where ${modelUsage.estimatedCostUsd} is null)::int`,
      cost: sql<string | null>`sum(${modelUsage.estimatedCostUsd})`,
    })
    .from(modelUsage)
    .where(inArray(modelUsage.agentRunId, [...runIds]))
    .groupBy(modelUsage.agentRunId);

  for (const row of rows) {
    totals.set(row.runId, {
      calls: row.calls,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      estimatedCostUsd: row.unpriced > 0 ? null : Number(row.cost ?? 0),
    });
  }
  return totals;
}

/** Estimated spend recorded for a project (unpriced calls count as zero). */
export async function projectSpendUsd(executor: DbExecutor, projectId: string): Promise<number> {
  const [row] = await executor
    .select({ total: sql<string | null>`sum(${modelUsage.estimatedCostUsd})` })
    .from(modelUsage)
    .where(eq(modelUsage.projectId, projectId));
  return Number(row?.total ?? 0);
}
