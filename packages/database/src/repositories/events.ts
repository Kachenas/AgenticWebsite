import type { AtlasEvent, EventStream } from "@atlas/contracts";
import { asc, desc, eq, gt, isNotNull, and, sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { agentEvents, agents, taskEvents, workflowEvents } from "../schema/index.js";

/**
 * Read model over the durable event tables (the outbox, ADR-012). Each table is written in the
 * same transaction as the change it records; this module maps rows to the shared envelope.
 */

function iso(date: Date): string {
  return date.toISOString();
}

async function workflowRows(
  executor: DbExecutor,
  where: ReturnType<typeof and>,
  order: "asc" | "desc",
  limit: number,
): Promise<AtlasEvent[]> {
  const rows = await executor
    .select()
    .from(workflowEvents)
    .where(where)
    .orderBy(order === "asc" ? asc(workflowEvents.sequence) : desc(workflowEvents.sequence))
    .limit(limit);
  return rows.map((r) => ({
    eventId: r.id,
    eventType: r.eventType,
    schemaVersion: r.schemaVersion,
    stream: "workflow" as const,
    sequence: r.sequence,
    projectId: r.projectId,
    occurredAt: iso(r.occurredAt),
    actor: { type: r.actorType, id: r.actorId },
    correlationId: r.correlationId,
    subject: { type: "workflow" as const, id: r.workflowRunId },
    payload: r.payload,
  }));
}

async function taskRows(
  executor: DbExecutor,
  where: ReturnType<typeof and>,
  order: "asc" | "desc",
  limit: number,
): Promise<AtlasEvent[]> {
  const rows = await executor
    .select()
    .from(taskEvents)
    .where(where)
    .orderBy(order === "asc" ? asc(taskEvents.sequence) : desc(taskEvents.sequence))
    .limit(limit);
  return rows.map((r) => ({
    eventId: r.id,
    eventType: r.eventType,
    schemaVersion: 1,
    stream: "task" as const,
    sequence: r.sequence,
    projectId: r.projectId,
    occurredAt: iso(r.occurredAt),
    actor: { type: r.actorType, id: r.actorId },
    correlationId: r.correlationId,
    subject: { type: "task" as const, id: r.taskId },
    payload: r.payload,
  }));
}

async function agentRows(
  executor: DbExecutor,
  where: ReturnType<typeof and>,
  order: "asc" | "desc",
  limit: number,
): Promise<AtlasEvent[]> {
  const rows = await executor
    .select({ event: agentEvents, agentKey: agents.key })
    .from(agentEvents)
    .leftJoin(agents, eq(agents.id, agentEvents.agentId))
    .where(and(where, isNotNull(agentEvents.agentRunId)))
    .orderBy(order === "asc" ? asc(agentEvents.sequence) : desc(agentEvents.sequence))
    .limit(limit);
  return rows.map(({ event: r, agentKey }) => ({
    eventId: r.id,
    eventType: r.eventType,
    schemaVersion: r.schemaVersion,
    stream: "agent" as const,
    sequence: r.sequence,
    projectId: r.projectId,
    occurredAt: iso(r.occurredAt),
    actor: { type: "agent", id: agentKey ?? r.agentId ?? "agent" },
    correlationId: r.correlationId,
    subject: { type: "agent_run" as const, id: r.agentRunId ?? "" },
    payload: { ...r.payload, ...(agentKey ? { agentKey } : {}) },
  }));
}

/** Events of one stream with `sequence > after`, oldest first. */
export async function listStreamEventsAfter(
  executor: DbExecutor,
  stream: EventStream,
  after: number,
  limit: number,
): Promise<AtlasEvent[]> {
  switch (stream) {
    case "workflow":
      return workflowRows(executor, and(gt(workflowEvents.sequence, after)), "asc", limit);
    case "task":
      return taskRows(executor, and(gt(taskEvents.sequence, after)), "asc", limit);
    case "agent":
      return agentRows(executor, and(gt(agentEvents.sequence, after)), "asc", limit);
  }
}

/** Highest sequence per stream (0 when empty): where a fresh publisher starts. */
export async function maxEventSequences(
  executor: DbExecutor,
): Promise<Record<EventStream, number>> {
  const max = async (table: typeof workflowEvents | typeof taskEvents | typeof agentEvents) => {
    const [row] = await executor
      .select({ value: sql<number>`coalesce(max(${table.sequence}), 0)::int` })
      .from(table);
    return row?.value ?? 0;
  };
  const [workflow, task, agent] = await Promise.all([
    max(workflowEvents),
    max(taskEvents),
    max(agentEvents),
  ]);
  return { workflow, task, agent };
}

/** A project's most recent events across all streams, newest first. */
export async function listProjectEvents(
  executor: DbExecutor,
  projectId: string,
  limit: number,
): Promise<AtlasEvent[]> {
  const [workflow, task, agent] = await Promise.all([
    workflowRows(executor, and(eq(workflowEvents.projectId, projectId)), "desc", limit),
    taskRows(executor, and(eq(taskEvents.projectId, projectId)), "desc", limit),
    agentRows(executor, and(eq(agentEvents.projectId, projectId)), "desc", limit),
  ]);
  return [...workflow, ...task, ...agent]
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.sequence - a.sequence)
    .slice(0, limit);
}
