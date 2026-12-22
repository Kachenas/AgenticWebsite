import { hostname } from "node:os";

/**
 * Component heartbeats (ARCHITECTURE.md §13: worker heartbeat and availability). Each component
 * of a process registers a probe; a timer writes one row per component with its status, so
 * failures and stale components are visible even when the process itself has died.
 */
export type ComponentStatus = "ok" | "degraded" | "failed" | "stopped";

export interface ComponentProbe {
  status: ComponentStatus;
  /** Small, non-sensitive details (counts, last error message). */
  details?: Record<string, string | number | boolean | null>;
}

export interface HeartbeatRow {
  component: string;
  instanceId: string;
  host: string;
  pid: number;
  status: ComponentStatus;
  details: Record<string, string | number | boolean | null>;
  startedAt: Date;
  beatAt: Date;
  intervalMs: number;
}

export interface HeartbeatSink {
  write(rows: readonly HeartbeatRow[]): Promise<void>;
}

export class HeartbeatRegistry {
  private readonly probes = new Map<string, () => ComponentProbe>();
  private readonly startedAt = new Date();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly sink: HeartbeatSink,
    readonly instanceId: string,
    readonly intervalMs = 10_000,
    private readonly onError: (message: string) => void = () => undefined,
  ) {}

  register(component: string, probe: () => ComponentProbe): void {
    this.probes.set(component, probe);
  }

  /** Write one heartbeat for every component now. Probe errors mark that component failed. */
  async beat(override?: ComponentStatus): Promise<void> {
    const now = new Date();
    const rows: HeartbeatRow[] = [];
    for (const [component, probe] of this.probes) {
      let result: ComponentProbe;
      try {
        result = override ? { status: override } : probe();
      } catch (error) {
        result = {
          status: "failed",
          details: { error: error instanceof Error ? error.message.slice(0, 200) : "probe failed" },
        };
      }
      rows.push({
        component,
        instanceId: this.instanceId,
        host: hostname(),
        pid: process.pid,
        status: result.status,
        details: result.details ?? {},
        startedAt: this.startedAt,
        beatAt: now,
        intervalMs: this.intervalMs,
      });
    }
    try {
      await this.sink.write(rows);
      this.lastError = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.lastError) this.onError(`heartbeat write failed: ${message}`);
      this.lastError = message;
    }
  }

  start(): void {
    if (this.timer) return;
    void this.beat();
    this.timer = setInterval(() => void this.beat(), this.intervalMs);
    this.timer.unref();
  }

  /** Stop beating and record every component as stopped (a clean shutdown, not a failure). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.beat("stopped");
  }
}

/** A heartbeat is stale after missing three intervals. */
export const STALE_AFTER_INTERVALS = 3;

export function heartbeatFreshness(
  beatAt: Date,
  intervalMs: number,
  now = new Date(),
): "fresh" | "stale" {
  return now.getTime() - beatAt.getTime() > intervalMs * STALE_AFTER_INTERVALS ? "stale" : "fresh";
}
