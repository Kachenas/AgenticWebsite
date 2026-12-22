import { metrics, type Meter } from "@opentelemetry/api";

import { ATTR } from "./attributes.js";

/**
 * Atlas metrics (ARCHITECTURE.md §13): agent runs, tool calls, model usage and cost, queue
 * depth, and heartbeat age. Instruments are no-ops until telemetry is initialised, and are only
 * exported when an OTLP endpoint is configured; the office's monitoring view reads the same facts
 * from PostgreSQL.
 */
export class AtlasMetrics {
  private readonly meter: Meter;
  private readonly runs;
  private readonly runDuration;
  private readonly toolCalls;
  private readonly toolDuration;
  private readonly tokens;
  private readonly cost;
  private readonly budgetStops;

  constructor(meter?: Meter) {
    this.meter = meter ?? metrics.getMeter("atlas");
    this.runs = this.meter.createCounter("atlas.agent_runs", {
      description: "Agent runs that reached a terminal status",
    });
    this.runDuration = this.meter.createHistogram("atlas.agent_run.duration", {
      unit: "ms",
      description: "Agent run duration",
    });
    this.toolCalls = this.meter.createCounter("atlas.tool_calls", {
      description: "Tool calls by tool and status",
    });
    this.toolDuration = this.meter.createHistogram("atlas.tool_call.duration", {
      unit: "ms",
      description: "Tool call latency",
    });
    this.tokens = this.meter.createCounter("atlas.model.tokens", {
      unit: "{token}",
      description: "Model tokens by direction",
    });
    this.cost = this.meter.createCounter("atlas.model.cost", {
      unit: "USD",
      description: "Estimated model cost (pricing-versioned list prices)",
    });
    this.budgetStops = this.meter.createCounter("atlas.budget.stops", {
      description: "Work refused or stopped because a budget was exhausted",
    });
  }

  agentRun(agentKey: string, status: string, durationMs: number | null): void {
    const attributes = { [ATTR.agentKey]: agentKey, [ATTR.status]: status };
    this.runs.add(1, attributes);
    if (durationMs !== null) this.runDuration.record(durationMs, attributes);
  }

  toolCall(toolName: string, status: string, durationMs: number): void {
    const attributes = { [ATTR.toolName]: toolName, [ATTR.status]: status };
    this.toolCalls.add(1, attributes);
    this.toolDuration.record(durationMs, attributes);
  }

  modelUsage(
    provider: string,
    model: string,
    usage: { inputTokens: number; outputTokens: number },
    costUsd: number | null,
  ): void {
    const base = { [ATTR.provider]: provider, [ATTR.model]: model };
    this.tokens.add(usage.inputTokens, { ...base, direction: "input" });
    this.tokens.add(usage.outputTokens, { ...base, direction: "output" });
    if (costUsd !== null) this.cost.add(costUsd, base);
  }

  budgetStop(scope: "project" | "run", component: string): void {
    this.budgetStops.add(1, { scope, [ATTR.component]: component });
  }

  /** Observable gauges sampled at export time (e.g. queue depth from the database). */
  gauge(
    name: string,
    description: string,
    read: () => readonly { value: number; attributes?: Record<string, string> }[],
  ): void {
    this.meter.createObservableGauge(name, { description }).addCallback((result) => {
      for (const point of read()) result.observe(point.value, point.attributes);
    });
  }
}

let shared: AtlasMetrics | null = null;

/** Process-wide instruments on the current global meter provider. */
export function atlasMetrics(): AtlasMetrics {
  shared ??= new AtlasMetrics();
  return shared;
}

/** Called when telemetry is (re)initialised, so instruments bind to the new provider. */
export function resetAtlasMetrics(): void {
  shared = null;
}
