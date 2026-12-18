import type { ActorType } from "@atlas/contracts";
import { and, asc, eq } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { auditLogs } from "../schema/index.js";

export interface Actor {
  type: ActorType;
  id: string;
}

export interface AuditEntry {
  projectId: string | null;
  actor: Actor;
  action: string;
  targetType: string;
  targetId: string;
  /** Must not contain secrets or credentials. */
  metadata?: Record<string, unknown>;
  correlationId?: string | null;
}

export interface AuditLogRecord extends Required<Omit<AuditEntry, "metadata">> {
  id: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

/** Insert an audit record. Pass a transaction to make it atomic with the audited change. */
export async function recordAudit(executor: DbExecutor, entry: AuditEntry): Promise<string> {
  const [row] = await executor
    .insert(auditLogs)
    .values({
      projectId: entry.projectId,
      actorType: entry.actor.type,
      actorId: entry.actor.id,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      metadata: entry.metadata ?? {},
      correlationId: entry.correlationId ?? null,
    })
    .returning({ id: auditLogs.id });
  if (!row) throw new Error("audit insert returned no row");
  return row.id;
}

export async function listAuditForTarget(
  executor: DbExecutor,
  target: { targetType: string; targetId: string },
): Promise<AuditLogRecord[]> {
  const rows = await executor
    .select()
    .from(auditLogs)
    .where(
      and(eq(auditLogs.targetType, target.targetType), eq(auditLogs.targetId, target.targetId)),
    )
    .orderBy(asc(auditLogs.createdAt));

  return rows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    actor: { type: row.actorType, id: row.actorId },
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    metadata: row.metadata,
    correlationId: row.correlationId,
    createdAt: row.createdAt,
  }));
}
