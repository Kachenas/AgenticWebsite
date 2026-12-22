import {
  SpanKind,
  SpanStatusCode,
  context,
  isSpanContextValid,
  metrics,
  propagation,
  trace,
  type Attributes,
  type Context,
  type Link,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";

import { resetAtlasMetrics } from "./metrics.js";
import { SinkSpanExporter, type SpanSink } from "./spans.js";

/**
 * OpenTelemetry set-up for an Atlas process (ARCHITECTURE.md §13, ADR-014).
 *
 * - Context propagates through async work (AsyncLocalStorage) and across HTTP with W3C
 *   `traceparent`.
 * - Spans always go to the optional `spanSink` (PostgreSQL in the API, so traces can be read
 *   locally) and, when `otlpEndpoint` is set, to an OpenTelemetry collector. Nothing leaves the
 *   machine unless an endpoint is configured.
 * - Metrics are exported only to a configured collector.
 */
export interface TelemetryOptions {
  serviceName: string;
  serviceVersion?: string;
  /** Base OTLP/HTTP endpoint, e.g. http://127.0.0.1:4318. Unset: no export off the machine. */
  otlpEndpoint?: string | null;
  spanSink?: SpanSink | null;
  /** Tests: extra exporters, flushed synchronously. */
  spanExporters?: SpanExporter[];
  metricReaders?: MetricReader[];
  metricsIntervalMs?: number;
}

export interface Telemetry {
  readonly tracer: Tracer;
  readonly meterProvider: MeterProvider;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export const TRACER_NAME = "atlas";

export function initTelemetry(options: TelemetryOptions): Telemetry {
  const resource = resourceFromAttributes({
    "service.name": options.serviceName,
    "service.version": options.serviceVersion ?? "0.0.0",
  });
  const processors: SpanProcessor[] = [];
  if (options.spanSink) {
    processors.push(
      new BatchSpanProcessor({
        exporter: new SinkSpanExporter(options.spanSink),
        scheduledDelayMillis: 1_000,
        maxExportBatchSize: 256,
        maxQueueSize: 8_192,
      }),
    );
  }
  for (const exporter of options.spanExporters ?? [])
    processors.push(new SimpleSpanProcessor({ exporter }));
  const endpoint = options.otlpEndpoint?.replace(/\/+$/, "");
  if (endpoint)
    processors.push(
      new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }) }),
    );

  const tracerProvider = new TracerProvider({ resource, spanProcessors: processors });
  const readers: MetricReader[] = [...(options.metricReaders ?? [])];
  if (endpoint) {
    readers.push(
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
        exportIntervalMillis: options.metricsIntervalMs ?? 15_000,
      }),
    );
  }
  const meterProvider = new MeterProvider({ resource, readers });

  // Replace any previous registration (tests create several in one process).
  trace.disable();
  context.disable();
  propagation.disable();
  metrics.disable();
  resetAtlasMetrics();
  metrics.setGlobalMeterProvider(meterProvider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(tracerProvider);

  return {
    tracer: tracerProvider.getTracer(TRACER_NAME),
    meterProvider,
    flush: async () => {
      await tracerProvider.forceFlush();
      await meterProvider.forceFlush();
    },
    shutdown: async () => {
      await tracerProvider.shutdown();
      await meterProvider.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
      metrics.disable();
      resetAtlasMetrics();
    },
  };
}

const tracer = (): Tracer => trace.getTracer(TRACER_NAME);

export interface SpanOptions {
  attributes?: Attributes;
  kind?: SpanKind;
  links?: Link[];
  /** Start a new trace instead of a child of the active span. */
  root?: boolean;
  /** Parent context to use instead of the active one (e.g. resumed from a stored traceparent). */
  parent?: Context;
  /**
   * Errors used for control flow (e.g. a workflow interrupt waiting for a human): recorded as an
   * `atlas.interrupted` attribute, not as a failure. Still rethrown.
   */
  isExpected?: (error: unknown) => boolean;
}

/**
 * Run `fn` inside a new active span. Errors are recorded (message only), mark the span as
 * failed, and are rethrown. Works as a no-op when telemetry is not initialised.
 */
export async function withSpan<T>(
  name: string,
  options: SpanOptions,
  fn: (span: Span) => Promise<T> | T,
): Promise<T> {
  const parent = options.parent ?? context.active();
  return tracer().startActiveSpan(
    name,
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      attributes: compact(options.attributes),
      links: options.links ?? [],
      root: options.root ?? false,
    },
    parent,
    async (span) => {
      try {
        const result = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (error) {
        if (options.isExpected?.(error)) {
          span.setAttribute("atlas.interrupted", true);
          span.setStatus({ code: SpanStatusCode.OK });
        } else {
          markFailed(span, error);
        }
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

export function markFailed(span: Span, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  span.setStatus({ code: SpanStatusCode.ERROR, message: message.slice(0, 500) });
  span.addEvent("exception", {
    "exception.type": error instanceof Error ? error.name : "Error",
    "exception.message": message.slice(0, 500),
  });
}

/** Ids of the active span, for persisting on records (`agent_runs.trace_id`, …). */
export function activeTraceIds(): { traceId: string; spanId: string } | null {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext || !isSpanContextValid(spanContext)) return null;
  return { traceId: spanContext.traceId, spanId: spanContext.spanId };
}

/** Serialise the active context as a W3C `traceparent` (to resume work later). */
export function activeTraceparent(): string | null {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier["traceparent"] ?? null;
}

/** Context whose parent is a stored or received `traceparent`. */
export function contextFromTraceparent(traceparent: string | null | undefined): Context {
  if (!traceparent) return context.active();
  return propagation.extract(context.active(), { traceparent });
}

/** A link to a stored `traceparent`, for work that resumes in a new trace. */
export function linkTo(traceparent: string | null | undefined): Link[] {
  if (!traceparent) return [];
  const spanContext = trace.getSpanContext(contextFromTraceparent(traceparent));
  return spanContext ? [{ context: spanContext }] : [];
}

function compact(attributes: Attributes | undefined): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

export { SpanKind, SpanStatusCode, context, trace };
export type { Span, Context };
