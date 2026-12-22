import {
  listActiveRuns,
  liveInstanceIds,
  pruneSpans,
  recordAgentRunEvent,
  recordAudit,
  transitionAgentRun,
  type ActiveRunRow,
  type AtlasDatabase,
} from "@atlas/database";
import type { AgentStatus } from "@atlas/contracts";
import { COMPONENTS, INSTANCE_ID, type ComponentProbe } from "@atlas/observability";

import type { Logger } from "./agent-step.js";

/**
 * Stuck-run detection (ADR-014). Every unfinished run is checked against two facts:
 *
 * - **orphaned:** the process instance that owns it no longer beats (crashed or stopped). It
 *   cannot finish, so it is failed as `interrupted` (retryable) and audited.
 * - **stalled:** no status change or tool call for `stallAfterMs`. It is still owned by a live
 *   process, so it is reported (an `agent.stalled` event, once per run) but not touched; the
 *   run's own timeout stops it.
 */
export type RunHealthReason = "orphaned" | "stalled";

export interface RunHealth {
  runId: string;
  agentKey: string;
  projectId: string;
  taskId: string | null;
  status: string;
  reason: RunHealthReason;
  instanceId: string | null;
  traceId: string | null;
  lastActivityAt: Date | null;
  idleMs: number;
}

export function classifyRuns(
  runs: readonly ActiveRunRow[],
  live: ReadonlySet<string>,
  options: {
    now: Date;
    stallAfterMs: number;
    currentInstance: string;
    /** Queue mode (ADR-017): queued runs of these agents wait for a worker; never orphaned. */
    keepQueuedAgentKeys?: ReadonlySet<string>;
  },
): RunHealth[] {
  const findings: RunHealth[] = [];
  for (const run of runs) {
    const last = run.lastActivityAt ?? run.createdAt;
    const idleMs = options.now.getTime() - last.getTime();
    const owner = run.instanceId;
    const waiting = run.status === "queued" && options.keepQueuedAgentKeys?.has(run.agentKey);
    const orphaned =
      !waiting && owner !== null && owner !== options.currentInstance && !live.has(owner);
    const stalled = idleMs > options.stallAfterMs;
    if (!orphaned && !stalled) continue;
    findings.push({
      runId: run.id,
      agentKey: run.agentKey,
      projectId: run.projectId,
      taskId: run.taskId,
      status: run.status,
      reason: orphaned ? "orphaned" : "stalled",
      instanceId: owner,
      traceId: run.traceId,
      lastActivityAt: run.lastActivityAt,
      idleMs,
    });
  }
  return findings;
}

export interface RunMonitorOptions {
  db: AtlasDatabase;
  logger: Logger;
  intervalMs: number;
  stallAfterMs: number;
  /** Delete stored spans older than this (0 keeps them). */
  spanRetentionMs: number;
  /** Queue mode (ADR-017): queued runs of these agents wait for a worker, not for this process. */
  keepQueuedAgentKeys?: ReadonlySet<string>;
  /**
   * Called after each check with the live instances, so the host can settle what a dead worker
   * left behind (blocked tasks, building deliveries).
   */
  afterCheck?: (live: ReadonlySet<string>) => Promise<void>;
}

export class RunMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly reportedStalls = new Set<string>();
  private last: { at: Date; findings: RunHealth[]; error: string | null } | null = null;
  private running: Promise<RunHealth[]> | null = null;

  constructor(private readonly options: RunMonitorOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.options.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** Latest findings (for the monitoring view). */
  findings(): RunHealth[] {
    return this.last?.findings ?? [];
  }

  probe(): ComponentProbe {
    if (!this.last) return { status: "ok", details: { checks: 0 } };
    return {
      status: this.last.error ? "degraded" : "ok",
      details: {
        lastCheckAt: this.last.at.toISOString(),
        stalled: this.last.findings.filter((f) => f.reason === "stalled").length,
        ...(this.last.error ? { error: this.last.error } : {}),
      },
    };
  }

  /** Run one check now (also used by tests). Concurrent calls share one check. */
  check(now: Date = new Date()): Promise<RunHealth[]> {
    this.running ??= this.runCheck(now).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runCheck(now: Date): Promise<RunHealth[]> {
    const { db, logger } = this.options;
    try {
      const [runs, live] = await Promise.all([listActiveRuns(db), liveInstanceIds(db, now)]);
      const findings = classifyRuns(runs, live, {
        now,
        stallAfterMs: this.options.stallAfterMs,
        currentInstance: INSTANCE_ID,
        ...(this.options.keepQueuedAgentKeys
          ? { keepQueuedAgentKeys: this.options.keepQueuedAgentKeys }
          : {}),
      });
      for (const finding of findings) {
        const run = runs.find((r) => r.id === finding.runId);
        if (!run) continue;
        if (finding.reason === "orphaned") await this.failOrphan(run, finding);
        else await this.reportStall(run, finding);
      }
      // Forget stalls that resolved, so a run that stalls again is reported again.
      const stalled = new Set(findings.filter((f) => f.reason === "stalled").map((f) => f.runId));
      for (const id of this.reportedStalls) if (!stalled.has(id)) this.reportedStalls.delete(id);

      if (this.options.afterCheck) await this.options.afterCheck(live);
      if (this.options.spanRetentionMs > 0) {
        await pruneSpans(db, new Date(now.getTime() - this.options.spanRetentionMs));
      }
      this.last = {
        at: now,
        findings: findings.filter((f) => f.reason === "stalled"),
        error: null,
      };
      return findings;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error({ err: error }, "run monitor check failed");
      this.last = { at: now, findings: this.last?.findings ?? [], error: message.slice(0, 200) };
      return [];
    }
  }

  private async failOrphan(run: ActiveRunRow, finding: RunHealth): Promise<void> {
    const { db, logger } = this.options;
    const failed = await db.transaction(async (tx) => {
      const updated = await transitionAgentRun(tx, run.id, [run.status as AgentStatus], "failed", {
        endedAt: new Date(),
        error: {
          failureClass: "interrupted",
          code: "orphaned",
          message:
            "The process running this run stopped (no heartbeat); it was marked failed and can be retried",
          retryable: true,
        },
      });
      if (!updated) return false;
      await recordAudit(tx, {
        projectId: run.projectId,
        actor: { type: "system", id: COMPONENTS.monitor },
        action: "agent_run.orphaned",
        targetType: "agent_run",
        targetId: run.id,
        metadata: { instanceId: run.instanceId, idleMs: finding.idleMs },
        correlationId: run.correlationId ?? run.id,
      });
      return true;
    });
    if (failed)
      logger.warn(
        { runId: run.id, instanceId: run.instanceId },
        "orphaned agent run marked failed",
      );
  }

  private async reportStall(run: ActiveRunRow, finding: RunHealth): Promise<void> {
    if (this.reportedStalls.has(run.id)) return;
    this.reportedStalls.add(run.id);
    await recordAgentRunEvent(this.options.db, run, "agent.stalled", {
      status: run.status,
      idleMs: finding.idleMs,
      lastActivityAt: finding.lastActivityAt?.toISOString() ?? null,
    });
    this.options.logger.warn(
      { runId: run.id, agentKey: run.agentKey, idleMs: finding.idleMs },
      "agent run stalled",
    );
  }
}
