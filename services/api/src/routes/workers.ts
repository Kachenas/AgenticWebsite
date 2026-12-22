import { setWorkerStatusInputSchema, workerIdParamsSchema, type Worker } from "@atlas/contracts";
import {
  getWorker,
  listWorkers,
  recordAudit,
  setWorkerStatus,
  type Actor,
  type AtlasDatabase,
  type WorkerRow,
} from "@atlas/database";
import { heartbeatFreshness } from "@atlas/observability";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { requireRole } from "../auth.js";
import { conflict, notFound, parseOrThrow } from "../errors.js";

export interface WorkerRouteOptions {
  db: AtlasDatabase;
  resolveActor: (request: FastifyRequest) => Actor;
  /** Queued jobs per kind, when the queue is in use. */
  queueCounts?: () => Promise<Record<string, Record<string, number>>>;
}

export function toWorkerDto(row: WorkerRow, now = new Date()): Worker {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    version: row.version,
    capabilities: row.capabilities,
    status: row.status,
    freshness: heartbeatFreshness(row.lastSeenAt, row.heartbeatIntervalMs, now),
    activeJobs: row.activeJobs,
    registeredAt: row.registeredAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

/** Execution workers and the job queue (ADR-017). */
export function registerWorkerRoutes(app: FastifyInstance, options: WorkerRouteOptions): void {
  const { db } = options;

  app.get("/workers", async () => ({
    items: (await listWorkers(db)).map((row) => toWorkerDto(row)),
    queue: options.queueCounts ? await options.queueCounts().catch(() => null) : null,
  }));

  /**
   * Disable a worker (it stops taking jobs; running jobs finish) or re-enable it. Changing who
   * may execute agent work is a protected action: owner only, audited.
   */
  app.put("/workers/:workerId/status", async (request) => {
    requireRole(request, "owner");
    const { workerId } = parseOrThrow(workerIdParamsSchema, request.params, "params");
    const { status } = parseOrThrow(setWorkerStatusInputSchema, request.body, "body");
    const current = await getWorker(db, workerId);
    if (!current) throw notFound("Worker not found");
    if (current.status === "stopped" && status === "active") {
      throw conflict("A stopped worker re-registers itself when it starts");
    }
    const updated = await setWorkerStatus(db, workerId, status);
    if (!updated) throw notFound("Worker not found");
    await recordAudit(db, {
      projectId: null,
      actor: options.resolveActor(request),
      action: status === "disabled" ? "worker.disabled" : "worker.enabled",
      targetType: "worker",
      targetId: workerId,
      metadata: { previousStatus: current.status, name: current.name },
      correlationId: request.correlationId,
    });
    return toWorkerDto(updated);
  });
}
