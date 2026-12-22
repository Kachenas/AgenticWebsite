import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { ExportResultCode, hrTimeToMilliseconds, type ExportResult } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";

/**
 * A finished span as Atlas stores it (`trace_spans`), so traces can be read in the office
 * without running a tracing backend. Attribute values are scalars and bounded in size.
 */
export interface SpanRecord {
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

export interface SpanSink {
  write(records: readonly SpanRecord[]): Promise<void>;
}

const KINDS: Record<SpanKind, SpanRecord["kind"]> = {
  [SpanKind.INTERNAL]: "internal",
  [SpanKind.SERVER]: "server",
  [SpanKind.CLIENT]: "client",
  [SpanKind.PRODUCER]: "producer",
  [SpanKind.CONSUMER]: "consumer",
};
const MAX_STRING = 512;
const MAX_ATTRIBUTES = 64;

function scalars(attributes: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [key, value] of Object.entries(attributes)) {
    if (n >= MAX_ATTRIBUTES || value === undefined) continue;
    if (typeof value === "string") out[key] = value.slice(0, MAX_STRING);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else out[key] = JSON.stringify(value).slice(0, MAX_STRING);
    n += 1;
  }
  return out;
}

export function toSpanRecord(span: ReadableSpan): SpanRecord {
  const { traceId, spanId } = span.spanContext();
  const service = span.resource.attributes["service.name"];
  return {
    traceId,
    spanId,
    parentSpanId: span.parentSpanContext?.spanId ?? null,
    name: span.name.slice(0, 200),
    kind: KINDS[span.kind],
    status:
      span.status.code === SpanStatusCode.ERROR
        ? "error"
        : span.status.code === SpanStatusCode.OK
          ? "ok"
          : "unset",
    statusMessage: span.status.message?.slice(0, 500) ?? null,
    startedAt: new Date(hrTimeToMilliseconds(span.startTime)),
    durationMs: Math.max(0, Math.round(hrTimeToMilliseconds(span.duration) * 1000) / 1000),
    service: typeof service === "string" ? service : "atlas",
    attributes: scalars(span.attributes),
    events: span.events.slice(0, 16).map((e) => ({
      name: e.name.slice(0, 100),
      at: new Date(hrTimeToMilliseconds(e.time)),
      attributes: scalars(e.attributes ?? {}),
    })),
  };
}

/** Exports finished spans to a `SpanSink`. Sink failures drop the batch; they never throw. */
export class SinkSpanExporter implements SpanExporter {
  private pending = new Set<Promise<void>>();
  constructor(private readonly sink: SpanSink) {}

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    const write = this.sink
      .write(spans.map(toSpanRecord))
      .then(
        () => {
          done({ code: ExportResultCode.SUCCESS });
        },
        (error: unknown) => {
          done({
            code: ExportResultCode.FAILED,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        },
      )
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.pending);
  }

  async shutdown(): Promise<void> {
    await this.forceFlush();
  }
}

/**
 * Keep routine reads out of local storage: a successful GET request span with no child spans
 * records nothing worth keeping, and the office polls often. They are still exported to an
 * OTLP collector when one is configured.
 */
export function withoutRoutineReads(sink: SpanSink): SpanSink {
  return {
    write: (records) => {
      const parents = new Set(records.map((r) => r.parentSpanId).filter((id) => id !== null));
      const kept = records.filter(
        (r) =>
          !(
            r.kind === "server" &&
            r.attributes["http.request.method"] === "GET" &&
            r.status !== "error" &&
            !parents.has(r.spanId)
          ),
      );
      return kept.length > 0 ? sink.write(kept) : Promise.resolve();
    },
  };
}
