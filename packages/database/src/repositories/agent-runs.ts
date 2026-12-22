import { randomUUID } from "node:crypto";

import { TERMINAL_AGENT_STATUSES, type AgentStatus, type AgentRunOutcome } from "@atlas/contracts";
import { and, desc, eq, inArray, notInArray } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { agentEvents, agentRuns, agents, type AgentRunErrorJson } from "../schema/index.js";

export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AgentRunRecord = AgentRunRow & { agentKey: string };

export interface CreateAgentRunInput {
  agentId: string;
  projectId: string;
  taskId?: string | null;
  provider: string;
  model: string;
  promptVersion: string;
  correlationId: string;
  input: Record<string, unknown>;
  workflowRunId?: string | null;
  workflowStep?: string | null;
  attempt?: number;
  /** Trace of the work that starts the run (ADR-014). */
  traceId?: string | null;
  /** Process instance that will execute the run (for orphan detection). */
  instanceId?: string | null;
}

const selectWithKey = {
  run: agentRuns,
  agentKey: agents.key,
} as const;

async function recordStatusEvent(
  executor: DbExecutor,
  run: AgentRunRow,
  from: AgentStatus | null,
): Promise<void> {
  await executor.insert(agentEvents).values({
    id: randomUUID(),
    projectId: run.projectId,
    agentRunId: run.id,
    agentId: run.agentId,
    eventType: "agent.status_changed",
    schemaVersion: 1,
    correlationId: run.correlationId ?? run.id,
    payload: { runId: run.id, from, to: run.status, outcome: run.outcome },
    occurredAt: new Date(),
  });
}

/** Record a non-status event about a run (e.g. `agent.stalled`, ADR-014). */
export async function recordAgentRunEvent(
  executor: DbExecutor,
  run: Pick<AgentRunRow, "id" | "projectId" | "agentId" | "correlationId">,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await executor.insert(agentEvents).values({
    id: randomUUID(),
    projectId: run.projectId,
    agentRunId: run.id,
    agentId: run.agentId,
    eventType,
    schemaVersion: 1,
    correlationId: run.correlationId ?? run.id,
    payload: { runId: run.id, ...payload },
    occurredAt: new Date(),
  });
}

/**
 * Create a queued run and its first status event. Fails with a unique violation on
 * `agent_runs_one_active_per_agent_idx` if this agent already has an active run for the project.
 */
export async function createAgentRun(
  executor: DbExecutor,
  input: CreateAgentRunInput,
): Promise<AgentRunRow> {
  const [run] = await executor
    .insert(agentRuns)
    .values({ ...input, status: "queued", lastActivityAt: new Date() })
    .returning();
  if (!run) throw new Error("agent run insert returned no row");
  await recordStatusEvent(executor, run, null);
  return run;
}

export interface TransitionPatch {
  outcome?: AgentRunOutcome | null;
  error?: AgentRunErrorJson | null;
  startedAt?: Date;
  endedAt?: Date;
  model?: string;
}

/**
 * Move a run to `to` only if it is currently in one of `from` (optimistic guard), and record
 * an `agent.status_changed` event in the same executor. Returns null when the guard fails,
 * e.g. because the run was cancelled concurrently.
 */
export async function transitionAgentRun(
  executor: DbExecutor,
  runId: string,
  from: readonly AgentStatus[],
  to: AgentStatus,
  patch: TransitionPatch = {},
): Promise<AgentRunRow | null> {
  const [previous] = await executor
    .select({ status: agentRuns.status })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .for("update");
  if (!previous || !from.includes(previous.status)) return null;

  const [run] = await executor
    .update(agentRuns)
    .set({ status: to, lastActivityAt: new Date(), ...patch })
    .where(eq(agentRuns.id, runId))
    .returning();
  if (!run) return null;
  await recordStatusEvent(executor, run, previous.status);
  return run;
}

export async function getAgentRun(
  executor: DbExecutor,
  runId: string,
): Promise<AgentRunRecord | null> {
  const [row] = await executor
    .select(selectWithKey)
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  return row ? { ...row.run, agentKey: row.agentKey } : null;
}

export async function listAgentRunsForProject(
  executor: DbExecutor,
  projectId: string,
  limit: number,
): Promise<AgentRunRecord[]> {
  const rows = await executor
    .select(selectWithKey)
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(eq(agentRuns.projectId, projectId))
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .limit(limit);
  return rows.map((row) => ({ ...row.run, agentKey: row.agentKey }));
}

/** Most recent run of an agent for a project, any status. */
export async function latestAgentRun(
  executor: DbExecutor,
  projectId: string,
  agentId: string,
): Promise<AgentRunRow | null> {
  const [row] = await executor
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.projectId, projectId), eq(agentRuns.agentId, agentId)))
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .limit(1);
  return row ?? null;
}

/**
 * Mark every non-terminal run as failed with `interrupted`. Called at API startup: in-process
 * runs cannot survive a restart (ADR-006), so they must not appear to be running forever.
 * Only safe while a single API process executes runs.
 */
export async function failInterruptedRuns(
  executor: DbExecutor,
  /** Instances still beating (ADR-014): their runs are alive and left alone. */
  liveInstances: ReadonlySet<string> = new Set(),
  options: {
    /**
     * Agents whose `queued` runs wait in the job queue (queue mode, ADR-017): they belong to no
     * process until a worker claims them, so a restart does not interrupt them.
     */
    keepQueuedAgentIds?: ReadonlySet<string>;
  } = {},
): Promise<string[]> {
  const active = await executor
    .select({
      id: agentRuns.id,
      status: agentRuns.status,
      instanceId: agentRuns.instanceId,
      agentId: agentRuns.agentId,
    })
    .from(agentRuns)
    .where(notInArray(agentRuns.status, [...TERMINAL_AGENT_STATUSES]));

  const failed: string[] = [];
  for (const { id, status, instanceId, agentId } of active) {
    if (instanceId !== null && liveInstances.has(instanceId)) continue;
    if (status === "queued" && options.keepQueuedAgentIds?.has(agentId)) continue;
    const run = await transitionAgentRun(executor, id, [status], "failed", {
      endedAt: new Date(),
      error: {
        failureClass: "interrupted",
        code: "interrupted",
        message: "The run was interrupted by a service restart; submit it again to retry",
        retryable: true,
      },
    });
    if (run) failed.push(id);
  }
  return failed;
}

export async function getAgentRunsByIds(
  executor: DbExecutor,
  ids: readonly string[],
): Promise<AgentRunRow[]> {
  if (ids.length === 0) return [];
  return executor
    .select()
    .from(agentRuns)
    .where(inArray(agentRuns.id, [...ids]));
}

/** Runs started by a workflow step, newest attempt first. */
export async function listStepAttempts(
  executor: DbExecutor,
  workflowRunId: string,
  workflowStep: string,
): Promise<AgentRunRow[]> {
  return executor
    .select()
    .from(agentRuns)
    .where(
      and(eq(agentRuns.workflowRunId, workflowRunId), eq(agentRuns.workflowStep, workflowStep)),
    )
    .orderBy(desc(agentRuns.attempt));
}

/** Most recent runs of one agent across projects. */
export async function listAgentRunsForAgent(
  executor: DbExecutor,
  agentKey: string,
  limit: number,
): Promise<AgentRunRecord[]> {
  const rows = await executor
    .select(selectWithKey)
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(eq(agents.key, agentKey))
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .limit(limit);
  return rows.map((row) => ({ ...row.run, agentKey: row.agentKey }));
}
