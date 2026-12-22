import { and, asc, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { componentHeartbeats, traceSpans } from "../schema/index.js";

/**
 * Local trace storage and component heartbeats (ADR-014). Shapes mirror
 * `@atlas/observability`'s `SpanRecord` and `HeartbeatRow` without depending on it.
 */

export interface SpanInsert {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: "internal" | "server" | "client" | "producer" | "consumer";
  status: "unset" | "ok" | "error";
  statusMessage: string | null;
  startedAt: Date;
  durationMs: number;
  service: string;
  attributes: Record<string, string | number | boolean>;
  events: { name: string; at: Date; attributes: Record<string, string | number | boolean> }[];
}

export type TraceSpanRow = typeof traceSpans.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidAttr = (attributes: SpanInsert["attributes"], key: string): string | null => {
  const value = attributes[key];
  return typeof value === "string" && UUID.test(value) ? value : null;
};

/** Store finished spans. Duplicate span ids (re-exports) are ignored. */
export async function insertSpans(
  executor: DbExecutor,
  spans: readonly SpanInsert[],
): Promise<void> {
  if (spans.length === 0) return;
  await executor
    .insert(traceSpans)
    .values(
      spans.map((s) => ({
        traceId: s.traceId,
        spanId: s.spanId,
        parentSpanId: s.parentSpanId,
        name: s.name,
        kind: s.kind,
        status: s.status,
        statusMessage: s.statusMessage,
        service: s.service,
        startedAt: s.startedAt,
        durationMs: s.durationMs,
        projectId: uuidAttr(s.attributes, "atlas.project_id"),
        taskId: uuidAttr(s.attributes, "atlas.task_id"),
        agentRunId: uuidAttr(s.attributes, "atlas.agent_run_id"),
        workflowRunId: uuidAttr(s.attributes, "atlas.workflow_run_id"),
        attributes: s.attributes,
        events: s.events.map((e) => ({ ...e, at: e.at.toISOString() })),
      })),
    )
    .onConflictDoNothing();
}

/** Every span of a trace, oldest first. */
export async function listTraceSpans(
  executor: DbExecutor,
  traceId: string,
  limit = 2_000,
): Promise<TraceSpanRow[]> {
  return executor
    .select()
    .from(traceSpans)
    .where(eq(traceSpans.traceId, traceId))
    .orderBy(asc(traceSpans.startedAt))
    .limit(limit);
}

/**
 * Traces that touched a task: any trace with a span about the task or one of its runs. A
 * task's life spans several traces (execute, QA, fixes), so this returns them all.
 */
export async function listTraceIdsForTask(
  executor: DbExecutor,
  taskId: string,
  runIds: readonly string[],
  limit = 50,
): Promise<{ traceId: string; startedAt: Date }[]> {
  const where = runIds.length
    ? or(eq(traceSpans.taskId, taskId), inArray(traceSpans.agentRunId, [...runIds]))
    : eq(traceSpans.taskId, taskId);
  return executor
    .select({ traceId: traceSpans.traceId, startedAt: sql<Date>`min(${traceSpans.startedAt})` })
    .from(traceSpans)
    .where(where)
    .groupBy(traceSpans.traceId)
    .orderBy(sql`min(${traceSpans.startedAt}) desc`)
    .limit(limit);
}

export interface TraceSummary {
  traceId: string;
  rootName: string;
  startedAt: Date;
  durationMs: number;
  spanCount: number;
  errorCount: number;
  projectId: string | null;
  taskId: string | null;
}

/** Most recent traces, summarised (root span name, total duration, errors). */
export async function listRecentTraces(
  executor: DbExecutor,
  options: { since: Date; limit: number; projectId?: string },
): Promise<TraceSummary[]> {
  const rows = await executor
    .select({
      traceId: traceSpans.traceId,
      startedAt: sql<string>`min(${traceSpans.startedAt})`,
      endedAt: sql<string>`max(${traceSpans.startedAt} + (${traceSpans.durationMs} * interval '1 millisecond'))`,
      spanCount: sql<number>`count(*)::int`,
      errorCount: sql<number>`count(*) filter (where ${traceSpans.status} = 'error')::int`,
      rootName: sql<
        string | null
      >`min(${traceSpans.name}) filter (where ${traceSpans.parentSpanId} is null)`,
      projectId: sql<string | null>`min(${traceSpans.projectId}::text)`,
      taskId: sql<string | null>`min(${traceSpans.taskId}::text)`,
    })
    .from(traceSpans)
    .where(
      and(
        gte(traceSpans.startedAt, options.since),
        options.projectId ? eq(traceSpans.projectId, options.projectId) : undefined,
      ),
    )
    .groupBy(traceSpans.traceId)
    .orderBy(sql`min(${traceSpans.startedAt}) desc`)
    .limit(options.limit);
  return rows.map((r) => {
    const startedAt = new Date(r.startedAt);
    return {
      traceId: r.traceId,
      rootName: r.rootName ?? "(partial trace)",
      startedAt,
      durationMs: Math.max(0, new Date(r.endedAt).getTime() - startedAt.getTime()),
      spanCount: r.spanCount,
      errorCount: r.errorCount,
      projectId: r.projectId,
      taskId: r.taskId,
    };
  });
}

/** Delete spans older than `before`; returns how many were removed. */
export async function pruneSpans(executor: DbExecutor, before: Date): Promise<number> {
  const deleted = await executor
    .delete(traceSpans)
    .where(lt(traceSpans.startedAt, before))
    .returning({ spanId: traceSpans.spanId });
  return deleted.length;
}

// ----------------------------------------------------------------------------- heartbeats

export type HeartbeatUpsert = typeof componentHeartbeats.$inferInsert;
export type HeartbeatRecord = typeof componentHeartbeats.$inferSelect;

export async function upsertHeartbeats(
  executor: DbExecutor,
  rows: readonly HeartbeatUpsert[],
): Promise<void> {
  if (rows.length === 0) return;
  await executor
    .insert(componentHeartbeats)
    .values([...rows])
    .onConflictDoUpdate({
      target: [componentHeartbeats.component, componentHeartbeats.instanceId],
      set: {
        status: sql`excluded.status`,
        details: sql`excluded.details`,
        beatAt: sql`excluded.beat_at`,
        intervalMs: sql`excluded.interval_ms`,
        host: sql`excluded.host`,
        pid: sql`excluded.pid`,
      },
    });
}

/** Heartbeats seen since `since` (older instances are history, not monitoring). */
export async function listHeartbeats(
  executor: DbExecutor,
  since: Date,
): Promise<HeartbeatRecord[]> {
  return executor
    .select()
    .from(componentHeartbeats)
    .where(gte(componentHeartbeats.beatAt, since))
    .orderBy(desc(componentHeartbeats.beatAt), asc(componentHeartbeats.component));
}

/** Instances with a fresh, non-stopped heartbeat: anything else cannot be running work. */
export async function liveInstanceIds(
  executor: DbExecutor,
  now: Date = new Date(),
): Promise<Set<string>> {
  const rows = await executor
    .selectDistinct({ instanceId: componentHeartbeats.instanceId })
    .from(componentHeartbeats)
    .where(
      and(
        sql`${componentHeartbeats.status} <> 'stopped'`,
        sql`${componentHeartbeats.beatAt} > ${now}::timestamptz - (${componentHeartbeats.intervalMs} * 3 * interval '1 millisecond')`,
      ),
    );
  return new Set(rows.map((r) => r.instanceId));
}
