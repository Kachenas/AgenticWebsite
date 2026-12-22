import { TERMINAL_AGENT_STATUSES } from "@atlas/contracts";
import { and, asc, desc, eq, gte, inArray, notInArray, sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import {
  agentRuns,
  agents,
  evaluationResults,
  evaluationRuns,
  modelUsage,
  projects,
  toolCalls,
  workflowRuns,
} from "../schema/index.js";

/**
 * Read models for the monitoring view and the run monitor (ADR-014). Every figure comes from
 * the durable records (runs, tool calls, usage), so it survives restarts and needs no collector.
 */

export interface AgentRunStats {
  agentKey: string;
  total: number;
  byStatus: Record<string, number>;
  p50Ms: number | null;
  p95Ms: number | null;
}

export async function agentRunStats(executor: DbExecutor, since: Date): Promise<AgentRunStats[]> {
  const counts = await executor
    .select({
      agentKey: agents.key,
      status: agentRuns.status,
      n: sql<number>`count(*)::int`,
    })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(gte(agentRuns.createdAt, since))
    .groupBy(agents.key, agentRuns.status);
  const durations = await executor
    .select({
      agentKey: agents.key,
      p50: sql<
        number | null
      >`percentile_cont(0.5) within group (order by extract(epoch from (${agentRuns.endedAt} - ${agentRuns.startedAt})) * 1000)`,
      p95: sql<
        number | null
      >`percentile_cont(0.95) within group (order by extract(epoch from (${agentRuns.endedAt} - ${agentRuns.startedAt})) * 1000)`,
    })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(
      and(
        gte(agentRuns.createdAt, since),
        sql`${agentRuns.endedAt} is not null and ${agentRuns.startedAt} is not null`,
      ),
    )
    .groupBy(agents.key);

  const out = new Map<string, AgentRunStats>();
  for (const row of counts) {
    const entry = out.get(row.agentKey) ?? {
      agentKey: row.agentKey,
      total: 0,
      byStatus: {},
      p50Ms: null,
      p95Ms: null,
    };
    entry.total += row.n;
    entry.byStatus[row.status] = row.n;
    out.set(row.agentKey, entry);
  }
  for (const row of durations) {
    const entry = out.get(row.agentKey);
    if (!entry) continue;
    entry.p50Ms = row.p50 === null ? null : Math.round(row.p50);
    entry.p95Ms = row.p95 === null ? null : Math.round(row.p95);
  }
  return [...out.values()].sort((a, b) => a.agentKey.localeCompare(b.agentKey));
}

export interface ToolCallStats {
  toolName: string;
  total: number;
  failed: number;
  denied: number;
  p95Ms: number | null;
}

export async function toolCallStats(executor: DbExecutor, since: Date): Promise<ToolCallStats[]> {
  const rows = await executor
    .select({
      toolName: toolCalls.toolName,
      total: sql<number>`count(*)::int`,
      failed: sql<number>`count(*) filter (where ${toolCalls.status} = 'failed')::int`,
      denied: sql<number>`count(*) filter (where ${toolCalls.status} = 'denied')::int`,
      p95: sql<
        number | null
      >`percentile_cont(0.95) within group (order by ${toolCalls.durationMs})`,
    })
    .from(toolCalls)
    .where(gte(toolCalls.startedAt, since))
    .groupBy(toolCalls.toolName)
    .orderBy(asc(toolCalls.toolName));
  return rows.map((r) => ({
    toolName: r.toolName,
    total: r.total,
    failed: r.failed,
    denied: r.denied,
    p95Ms: r.p95 === null ? null : Math.round(r.p95),
  }));
}

export interface ActiveRunRow {
  id: string;
  agentId: string;
  agentKey: string;
  correlationId: string | null;
  projectId: string;
  taskId: string | null;
  status: string;
  instanceId: string | null;
  traceId: string | null;
  createdAt: Date;
  lastActivityAt: Date | null;
}

/** Runs that have not finished, oldest first. */
export async function listActiveRuns(executor: DbExecutor): Promise<ActiveRunRow[]> {
  return executor
    .select({
      id: agentRuns.id,
      agentId: agentRuns.agentId,
      agentKey: agents.key,
      correlationId: agentRuns.correlationId,
      projectId: agentRuns.projectId,
      taskId: agentRuns.taskId,
      status: agentRuns.status,
      instanceId: agentRuns.instanceId,
      traceId: agentRuns.traceId,
      createdAt: agentRuns.createdAt,
      lastActivityAt: agentRuns.lastActivityAt,
    })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(notInArray(agentRuns.status, [...TERMINAL_AGENT_STATUSES]))
    .orderBy(asc(agentRuns.createdAt));
}

export interface WorkQueueStats {
  /** Runs created but not started. */
  queuedRuns: number;
  oldestQueuedAt: Date | null;
  activeRuns: number;
  runningWorkflows: number;
  waitingWorkflows: number;
  oldestWaitingWorkflowAt: Date | null;
}

/**
 * Atlas has no external queue yet (the orchestrator runs in the API process, ADR-007): the
 * "queue" is runs that are queued or active and workflows that are running or waiting.
 */
export async function workQueueStats(executor: DbExecutor): Promise<WorkQueueStats> {
  const [runs] = await executor
    .select({
      queued: sql<number>`count(*) filter (where ${agentRuns.status} = 'queued')::int`,
      oldestQueued: sql<
        string | null
      >`min(${agentRuns.createdAt}) filter (where ${agentRuns.status} = 'queued')`,
      active: sql<number>`count(*)::int`,
    })
    .from(agentRuns)
    .where(notInArray(agentRuns.status, [...TERMINAL_AGENT_STATUSES]));
  const [flows] = await executor
    .select({
      running: sql<number>`count(*) filter (where ${workflowRuns.status} = 'running')::int`,
      waiting: sql<number>`count(*) filter (where ${workflowRuns.status} = 'waiting')::int`,
      oldestWaiting: sql<
        string | null
      >`min(${workflowRuns.updatedAt}) filter (where ${workflowRuns.status} = 'waiting')`,
    })
    .from(workflowRuns);
  return {
    queuedRuns: runs?.queued ?? 0,
    oldestQueuedAt: runs?.oldestQueued ? new Date(runs.oldestQueued) : null,
    activeRuns: runs?.active ?? 0,
    runningWorkflows: flows?.running ?? 0,
    waitingWorkflows: flows?.waiting ?? 0,
    oldestWaitingWorkflowAt: flows?.oldestWaiting ? new Date(flows.oldestWaiting) : null,
  };
}

// --------------------------------------------------------------------------------- spend

export interface ProjectSpend {
  projectId: string;
  projectName: string;
  budgetUsd: number | null;
  spentUsd: number;
  calls: number;
  unpricedCalls: number;
}

export async function projectSpendSummary(executor: DbExecutor): Promise<ProjectSpend[]> {
  const rows = await executor
    .select({
      projectId: projects.id,
      projectName: projects.name,
      budgetUsd: projects.budgetUsd,
      spent: sql<string | null>`sum(${modelUsage.estimatedCostUsd})`,
      calls: sql<number>`count(${modelUsage.id})::int`,
      unpriced: sql<number>`count(${modelUsage.id}) filter (where ${modelUsage.estimatedCostUsd} is null)::int`,
    })
    .from(projects)
    .leftJoin(modelUsage, eq(modelUsage.projectId, projects.id))
    .where(sql`${projects.archivedAt} is null`)
    .groupBy(projects.id)
    .orderBy(desc(sql`coalesce(sum(${modelUsage.estimatedCostUsd}), 0)`), asc(projects.name));
  return rows.map((r) => ({
    projectId: r.projectId,
    projectName: r.projectName,
    budgetUsd: r.budgetUsd,
    spentUsd: Number(r.spent ?? 0),
    calls: r.calls,
    unpricedCalls: r.unpriced,
  }));
}

export interface SpendBreakdown {
  agentKey: string;
  provider: string;
  model: string;
  pricingVersion: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  unpricedCalls: number;
}

/** Spend attributed by agent, provider, model, and pricing version (optionally per project). */
export async function spendBreakdown(
  executor: DbExecutor,
  options: { since: Date; projectId?: string },
): Promise<SpendBreakdown[]> {
  const rows = await executor
    .select({
      agentKey: agents.key,
      provider: modelUsage.provider,
      model: modelUsage.model,
      pricingVersion: modelUsage.pricingVersion,
      calls: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${modelUsage.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${modelUsage.outputTokens}), 0)::int`,
      cost: sql<string | null>`sum(${modelUsage.estimatedCostUsd})`,
      unpriced: sql<number>`count(*) filter (where ${modelUsage.estimatedCostUsd} is null)::int`,
    })
    .from(modelUsage)
    .innerJoin(agentRuns, eq(agentRuns.id, modelUsage.agentRunId))
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(
      and(
        gte(modelUsage.createdAt, options.since),
        options.projectId ? eq(modelUsage.projectId, options.projectId) : undefined,
      ),
    )
    .groupBy(agents.key, modelUsage.provider, modelUsage.model, modelUsage.pricingVersion)
    .orderBy(asc(agents.key), asc(modelUsage.model));
  return rows.map((r) => ({
    agentKey: r.agentKey,
    provider: r.provider,
    model: r.model,
    pricingVersion: r.pricingVersion,
    calls: r.calls,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    costUsd: Number(r.cost ?? 0),
    unpricedCalls: r.unpriced,
  }));
}

// -------------------------------------------------------------------------------- budgets

export async function getProjectBudgetUsd(
  executor: DbExecutor,
  projectId: string,
): Promise<{ exists: boolean; budgetUsd: number | null }> {
  const [row] = await executor
    .select({ budgetUsd: projects.budgetUsd })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return row ? { exists: true, budgetUsd: row.budgetUsd } : { exists: false, budgetUsd: null };
}

export async function setProjectBudgetUsd(
  executor: DbExecutor,
  projectId: string,
  budgetUsd: number | null,
): Promise<boolean> {
  const updated = await executor
    .update(projects)
    .set({ budgetUsd })
    .where(eq(projects.id, projectId))
    .returning({ id: projects.id });
  return updated.length === 1;
}

/** Estimated spend of one run so far (unpriced calls count as zero). */
export async function runSpendUsd(executor: DbExecutor, agentRunId: string): Promise<number> {
  const [row] = await executor
    .select({ total: sql<string | null>`sum(${modelUsage.estimatedCostUsd})` })
    .from(modelUsage)
    .where(eq(modelUsage.agentRunId, agentRunId));
  return Number(row?.total ?? 0);
}

// ---------------------------------------------------------------------------- evaluations

export type EvaluationRunRow = typeof evaluationRuns.$inferSelect;
export type EvaluationRunInsert = Omit<typeof evaluationRuns.$inferInsert, "id" | "createdAt">;
export type EvaluationResultRow = typeof evaluationResults.$inferSelect;
export type EvaluationResultInsert = Omit<
  typeof evaluationResults.$inferInsert,
  "id" | "evaluationRunId"
>;

/** Store an evaluation run and all its case results atomically. */
export async function insertEvaluationRun(
  executor: DbExecutor,
  run: EvaluationRunInsert,
  results: readonly EvaluationResultInsert[],
): Promise<EvaluationRunRow> {
  const [created] = await executor.insert(evaluationRuns).values(run).returning();
  if (!created) throw new Error("evaluation run insert returned no row");
  if (results.length > 0)
    await executor
      .insert(evaluationResults)
      .values(results.map((r) => ({ ...r, evaluationRunId: created.id })));
  return created;
}

export async function listEvaluationRuns(
  executor: DbExecutor,
  options: { limit: number; suite?: string },
): Promise<EvaluationRunRow[]> {
  return executor
    .select()
    .from(evaluationRuns)
    .where(options.suite ? eq(evaluationRuns.suite, options.suite) : undefined)
    .orderBy(desc(evaluationRuns.createdAt))
    .limit(options.limit);
}

export async function getEvaluationRun(
  executor: DbExecutor,
  id: string,
): Promise<{ run: EvaluationRunRow; results: EvaluationResultRow[] } | null> {
  const [run] = await executor
    .select()
    .from(evaluationRuns)
    .where(eq(evaluationRuns.id, id))
    .limit(1);
  if (!run) return null;
  const results = await executor
    .select()
    .from(evaluationResults)
    .where(inArray(evaluationResults.evaluationRunId, [id]))
    .orderBy(asc(evaluationResults.caseId));
  return { run, results };
}

/** Unpriced call count and pricing versions used for a project's recorded spend. */
export async function projectUsageInfo(
  executor: DbExecutor,
  projectId: string,
): Promise<{ unpricedCalls: number; pricingVersions: string[] }> {
  const rows = await executor
    .select({
      pricingVersion: modelUsage.pricingVersion,
      unpriced: sql<number>`count(*) filter (where ${modelUsage.estimatedCostUsd} is null)::int`,
    })
    .from(modelUsage)
    .where(eq(modelUsage.projectId, projectId))
    .groupBy(modelUsage.pricingVersion)
    .orderBy(asc(modelUsage.pricingVersion));
  return {
    unpricedCalls: rows.reduce((n, r) => n + r.unpriced, 0),
    pricingVersions: rows.map((r) => r.pricingVersion),
  };
}

/** Ids of every run that worked on a task (newest first). */
export async function listRunIdsForTask(executor: DbExecutor, taskId: string): Promise<string[]> {
  const rows = await executor
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(eq(agentRuns.taskId, taskId))
    .orderBy(desc(agentRuns.createdAt));
  return rows.map((r) => r.id);
}
