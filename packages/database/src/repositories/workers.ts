import type { ExecutionJobKind, WorkerStatus } from "@atlas/contracts";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { agentRuns, workers } from "../schema/index.js";

/** Worker registry and cross-process run control (ADR-017). */

export type WorkerRow = typeof workers.$inferSelect;

export interface WorkerRegistration {
  id: string;
  name: string;
  host: string;
  version: string;
  capabilities: ExecutionJobKind[];
  heartbeatIntervalMs: number;
}

/**
 * Register (or re-register) a worker. A worker the owner disabled stays disabled across
 * restarts; any other status becomes `active`.
 */
export async function registerWorker(
  executor: DbExecutor,
  worker: WorkerRegistration,
): Promise<WorkerRow> {
  const [row] = await executor
    .insert(workers)
    .values({ ...worker, status: "active", activeJobs: 0 })
    .onConflictDoUpdate({
      target: workers.id,
      set: {
        name: worker.name,
        host: worker.host,
        version: worker.version,
        capabilities: worker.capabilities,
        heartbeatIntervalMs: worker.heartbeatIntervalMs,
        lastSeenAt: sql`now()`,
        status: sql`case when ${workers.status} = 'disabled' then 'disabled' else 'active' end`,
      },
    })
    .returning();
  if (!row) throw new Error("worker registration returned no row");
  return row;
}

/** Heartbeat: returns the worker's current status (the owner may have disabled it). */
export async function touchWorker(
  executor: DbExecutor,
  id: string,
  activeJobs: number,
): Promise<WorkerStatus | null> {
  const [row] = await executor
    .update(workers)
    .set({ lastSeenAt: sql`now()`, activeJobs })
    .where(eq(workers.id, id))
    .returning({ status: workers.status });
  return row?.status ?? null;
}

export async function setWorkerStatus(
  executor: DbExecutor,
  id: string,
  status: WorkerStatus,
  options: { onlyFrom?: WorkerStatus[] } = {},
): Promise<WorkerRow | null> {
  const [row] = await executor
    .update(workers)
    .set({ status })
    .where(
      options.onlyFrom
        ? and(eq(workers.id, id), inArray(workers.status, options.onlyFrom))
        : eq(workers.id, id),
    )
    .returning();
  return row ?? null;
}

export async function getWorker(executor: DbExecutor, id: string): Promise<WorkerRow | null> {
  const [row] = await executor.select().from(workers).where(eq(workers.id, id)).limit(1);
  return row ?? null;
}

export async function listWorkers(executor: DbExecutor): Promise<WorkerRow[]> {
  return executor.select().from(workers).orderBy(workers.name, workers.id);
}

/** Record a cancellation request for a run executing elsewhere. */
export async function requestRunCancel(executor: DbExecutor, runId: string): Promise<boolean> {
  const rows = await executor
    .update(agentRuns)
    .set({ cancelRequestedAt: sql`coalesce(${agentRuns.cancelRequestedAt}, now())` })
    .where(eq(agentRuns.id, runId))
    .returning({ id: agentRuns.id });
  return rows.length > 0;
}

/** Of `runIds`, those whose cancellation was requested. */
export async function cancelRequested(
  executor: DbExecutor,
  runIds: readonly string[],
): Promise<string[]> {
  if (runIds.length === 0) return [];
  const rows = await executor
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(inArray(agentRuns.id, [...runIds]), isNotNull(agentRuns.cancelRequestedAt)));
  return rows.map((r) => r.id);
}

/** Take ownership of a queued run for this process; false if it is no longer queued. */
export async function claimQueuedRun(
  executor: DbExecutor,
  runId: string,
  instanceId: string,
): Promise<boolean> {
  const rows = await executor
    .update(agentRuns)
    .set({ instanceId, lastActivityAt: sql`now()` })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "queued")))
    .returning({ id: agentRuns.id });
  return rows.length > 0;
}
