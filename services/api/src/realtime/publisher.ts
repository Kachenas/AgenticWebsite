import { EVENT_STREAMS, type AtlasEvent, type EventStream } from "@atlas/contracts";

/**
 * Outbox publisher (ADR-012). The durable event tables are the outbox: each row is committed
 * in the same transaction as the change it describes. This publisher tails them by sequence and
 * pushes notifications; clients then re-fetch authoritative state from the API.
 *
 * Identity sequences are assigned at insert time, not commit time, so a slow transaction can
 * commit sequence 10 after sequence 11 is visible. Events are therefore delivered as soon as
 * they are visible (in any order), while the per-stream watermark only advances over
 * contiguous delivered sequences. A missing sequence is waited for up to `gapGraceMs` (it
 * usually belongs to a rolled-back transaction) and then skipped. Duplicates are never emitted
 * by one publisher; clients still deduplicate by `eventId`.
 */

export interface PublisherSource {
  maxSequences(): Promise<Record<EventStream, number>>;
  eventsAfter(stream: EventStream, after: number, limit: number): Promise<AtlasEvent[]>;
}

export interface PublisherOptions {
  intervalMs?: number;
  gapGraceMs?: number;
  batchSize?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

interface StreamState {
  watermark: number;
  delivered: Set<number>;
  gapSince: Map<number, number>;
}

export class EventPublisher {
  private readonly streams = new Map<EventStream, StreamState>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private failing = false;
  private readonly intervalMs: number;
  private readonly gapGraceMs: number;
  private readonly batchSize: number;
  private readonly now: () => number;

  constructor(
    private readonly source: PublisherSource,
    private readonly emit: (event: AtlasEvent) => void,
    /** Called when events may have been missed; clients should re-fetch everything. */
    private readonly resync: () => void,
    private readonly options: PublisherOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 250;
    this.gapGraceMs = options.gapGraceMs ?? 60_000;
    this.batchSize = options.batchSize ?? 500;
    this.now = options.now ?? Date.now;
  }

  /** Start from the current end of every stream (clients load existing state via the API). */
  async start(): Promise<void> {
    const max = await this.source.maxSequences();
    for (const stream of EVENT_STREAMS) {
      this.streams.set(stream, {
        watermark: max[stream],
        delivered: new Set(),
        gapSince: new Map(),
      });
    }
    this.timer = setInterval(() => {
      this.running ??= this.tick().finally(() => {
        this.running = null;
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One polling pass over every stream. Public for tests. */
  async tick(): Promise<void> {
    try {
      for (const stream of EVENT_STREAMS) await this.pollStream(stream);
      if (this.failing) {
        // Polling recovered; nothing was lost (the watermark held), but tell clients to
        // refresh in case they acted on stale state meanwhile.
        this.failing = false;
        this.resync();
      }
    } catch (error) {
      this.failing = true;
      this.options.onError?.(error);
    }
  }

  private async pollStream(stream: EventStream): Promise<void> {
    const state = this.streams.get(stream);
    if (!state) return;
    const events = await this.source.eventsAfter(stream, state.watermark, this.batchSize);
    for (const event of events) {
      if (event.sequence <= state.watermark || state.delivered.has(event.sequence)) continue;
      state.delivered.add(event.sequence);
      state.gapSince.delete(event.sequence);
      this.emit(event);
    }
    this.advance(state);
  }

  private advance(state: StreamState): void {
    const highest = Math.max(state.watermark, ...state.delivered);
    while (state.watermark < highest) {
      const next = state.watermark + 1;
      if (state.delivered.delete(next)) {
        state.watermark = next;
        continue;
      }
      // A gap below a delivered event: wait for its transaction, then give up on it.
      const since = state.gapSince.get(next) ?? this.now();
      state.gapSince.set(next, since);
      if (this.now() - since < this.gapGraceMs) return;
      state.gapSince.delete(next);
      state.watermark = next;
    }
  }

  /** Heartbeat probe (ADR-014): degraded while polling fails. */
  health(): { status: "ok" | "degraded" | "failed"; details: Record<string, number | boolean> } {
    return {
      status: this.timer === null ? "failed" : this.failing ? "degraded" : "ok",
      details: { polling: this.timer !== null, ...this.watermarks() },
    };
  }

  /** Watermark per stream (tests and diagnostics). */
  watermarks(): Record<string, number> {
    return Object.fromEntries(
      [...this.streams].map(([stream, state]) => [stream, state.watermark]),
    );
  }
}
