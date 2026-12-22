import { Writable } from "node:stream";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ATTR,
  HeartbeatRegistry,
  SpanKind,
  activeTraceIds,
  activeTraceparent,
  contextFromTraceparent,
  createLogger,
  heartbeatFreshness,
  initTelemetry,
  linkTo,
  withSpan,
  withoutRoutineReads,
  type HeartbeatRow,
  type SpanRecord,
  type Telemetry,
} from "./index.js";

let telemetry: Telemetry;
let memory: InMemorySpanExporter;
let stored: SpanRecord[];

beforeEach(() => {
  memory = new InMemorySpanExporter();
  stored = [];
  telemetry = initTelemetry({
    serviceName: "atlas-test",
    spanExporters: [memory],
    spanSink: {
      write: (records) => {
        stored.push(...records);
        return Promise.resolve();
      },
    },
  });
});
afterEach(async () => {
  await telemetry.shutdown();
});

describe("tracing", () => {
  it("nests spans across async work and records Atlas ids", async () => {
    let inner: { traceId: string; spanId: string } | null = null;
    await withSpan(
      "api POST /tasks/:id/execute",
      { kind: SpanKind.SERVER, attributes: { [ATTR.taskId]: "t1", [ATTR.projectId]: undefined } },
      async () => {
        await new Promise((r) => setTimeout(r, 5));
        await withSpan("agent.run developer", { attributes: { [ATTR.agentRunId]: "r1" } }, () =>
          withSpan("tool workspace.read_file", {}, async () => {
            await Promise.resolve();
            inner = activeTraceIds();
          }),
        );
      },
    );
    await telemetry.flush();
    const spans = memory.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual([
      "tool workspace.read_file",
      "agent.run developer",
      "api POST /tasks/:id/execute",
    ]);
    const [tool, agent, api] = spans;
    expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(1);
    expect(tool?.parentSpanContext?.spanId).toBe(agent?.spanContext().spanId);
    expect(agent?.parentSpanContext?.spanId).toBe(api?.spanContext().spanId);
    expect(inner).toEqual({
      traceId: tool?.spanContext().traceId,
      spanId: tool?.spanContext().spanId,
    });
    // Undefined attributes are dropped, not stored as "undefined".
    expect(api?.attributes).toEqual({ [ATTR.taskId]: "t1" });

    // The sink receives the same spans as plain records.
    expect(stored.map((s) => s.name).sort()).toEqual(spans.map((s) => s.name).sort());
    const record = stored.find((s) => s.name === "agent.run developer");
    expect(record).toMatchObject({
      kind: "internal",
      status: "ok",
      service: "atlas-test",
      parentSpanId: api?.spanContext().spanId,
      attributes: { [ATTR.agentRunId]: "r1" },
    });
  });

  it("marks failed spans and rethrows", async () => {
    await expect(
      withSpan("tool workspace.execute_command", {}, () => {
        throw new Error("command denied");
      }),
    ).rejects.toThrow("command denied");
    await telemetry.flush();
    const [span] = stored;
    expect(span).toMatchObject({ status: "error", statusMessage: "command denied" });
    expect(span?.events[0]).toMatchObject({
      name: "exception",
      attributes: { "exception.message": "command denied" },
    });
  });

  it("resumes a stored traceparent as parent or link", async () => {
    let traceparent: string | null = null;
    let original = "";
    await withSpan("workflow.start", {}, () => {
      traceparent = activeTraceparent();
      original = activeTraceIds()?.traceId ?? "";
    });
    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);

    await withSpan("workflow.resume", { parent: contextFromTraceparent(traceparent) }, () => {
      expect(activeTraceIds()?.traceId).toBe(original);
    });
    await withSpan("workflow.approval", { root: true, links: linkTo(traceparent) }, () => {
      expect(activeTraceIds()?.traceId).not.toBe(original);
    });
    await telemetry.flush();
    const approval = memory.getFinishedSpans().find((s) => s.name === "workflow.approval");
    expect(approval?.links[0]?.context.traceId).toBe(original);
    expect(linkTo(null)).toEqual([]);
  });

  it("is a no-op outside a span", () => {
    expect(activeTraceIds()).toBeNull();
    expect(activeTraceparent()).toBeNull();
  });
});

describe("local span storage", () => {
  it("drops routine successful GET reads but keeps failures, writes, and reads with children", async () => {
    const written: string[] = [];
    const sink = withoutRoutineReads({
      write: (records) => {
        written.push(...records.map((r) => r.name));
        return Promise.resolve();
      },
    });
    const record = (
      name: string,
      method: string,
      status: "ok" | "error",
      spanId: string,
      parent: string | null = null,
    ) =>
      ({
        traceId: "t",
        spanId,
        parentSpanId: parent,
        name,
        kind: parent ? "internal" : "server",
        status,
        statusMessage: null,
        startedAt: new Date(),
        durationMs: 1,
        service: "s",
        attributes: (parent ? {} : { "http.request.method": method }) as SpanRecord["attributes"],
        events: [],
      }) satisfies SpanRecord;
    await sink.write([
      record("GET /projects", "GET", "ok", "1"),
      record("GET /broken", "GET", "error", "2"),
      record("POST /projects", "POST", "ok", "3"),
      record("GET /tasks/:id/trace", "GET", "ok", "4"),
      record("db.query", "", "ok", "5", "4"),
    ]);
    expect(written).toEqual(["GET /broken", "POST /projects", "GET /tasks/:id/trace", "db.query"]);
  });
});

describe("logger", () => {
  const capture = () => {
    const lines: Record<string, unknown>[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
        done();
      },
    });
    return { lines, logger: createLogger({ destination, base: { instanceId: "i1" } }) };
  };

  it("redacts secrets wherever they appear", () => {
    const { lines, logger } = capture();
    logger.info(
      {
        req: { headers: { authorization: "Bearer abc", cookie: "atlas_session=x", accept: "*/*" } },
        body: { token: "t0ken-value", name: "ok" },
        apiKey: "sk-123",
        env: { ATLAS_ACCESS_TOKEN: "zzz", NODE_ENV: "test" },
      },
      "request",
    );
    const text = JSON.stringify(lines);
    for (const secret of ["Bearer abc", "atlas_session=x", "t0ken-value", "sk-123", "zzz"])
      expect(text).not.toContain(secret);
    expect(lines[0]).toMatchObject({
      instanceId: "i1",
      req: { headers: { accept: "*/*", authorization: "[redacted]" } },
      body: { name: "ok", token: "[redacted]" },
      env: { NODE_ENV: "test" },
    });
  });

  it("adds trace and span ids inside a span", async () => {
    const { lines, logger } = capture();
    logger.info("outside");
    await withSpan("work", {}, () => {
      logger.info("inside");
    });
    expect(lines[0]?.["trace_id"]).toBeUndefined();
    expect(lines[1]?.["trace_id"]).toMatch(/^[0-9a-f]{32}$/);
    expect(lines[1]?.["span_id"]).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("heartbeats", () => {
  it("writes one row per component, marks failing probes, and records a clean stop", async () => {
    const writes: HeartbeatRow[][] = [];
    const registry = new HeartbeatRegistry(
      {
        write: (rows) => {
          writes.push([...rows]);
          return Promise.resolve();
        },
      },
      "instance-1",
      1_000,
    );
    registry.register("api", () => ({ status: "ok" }));
    registry.register("realtime-publisher", () => ({ status: "degraded", details: { lag: 3 } }));
    registry.register("qa-executor", () => {
      throw new Error("probe exploded");
    });
    await registry.beat();
    expect(writes[0]?.map((r) => [r.component, r.status])).toEqual([
      ["api", "ok"],
      ["realtime-publisher", "degraded"],
      ["qa-executor", "failed"],
    ]);
    expect(writes[0]?.[2]?.details).toEqual({ error: "probe exploded" });
    expect(writes[0]?.[0]).toMatchObject({ instanceId: "instance-1", intervalMs: 1_000 });

    await registry.stop();
    expect(writes[1]?.every((r) => r.status === "stopped")).toBe(true);
  });

  it("reports sink failures once and keeps going", async () => {
    const errors: string[] = [];
    const registry = new HeartbeatRegistry(
      { write: () => Promise.reject(new Error("db down")) },
      "i",
      1_000,
      (m) => errors.push(m),
    );
    registry.register("api", () => ({ status: "ok" }));
    await registry.beat();
    await registry.beat();
    expect(errors).toEqual(["heartbeat write failed: db down"]);
  });

  it("is stale after three missed intervals", () => {
    const now = new Date("2026-12-22T12:00:00Z");
    expect(heartbeatFreshness(new Date(now.getTime() - 25_000), 10_000, now)).toBe("fresh");
    expect(heartbeatFreshness(new Date(now.getTime() - 31_000), 10_000, now)).toBe("stale");
  });
});
