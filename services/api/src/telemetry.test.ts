import { randomUUID } from "node:crypto";

import type { Project } from "@atlas/contracts";
import type { ProjectRepository } from "@atlas/database";
import {
  activeTraceIds,
  initTelemetry,
  withSpan,
  type SpanRecord,
  type Telemetry,
} from "@atlas/observability";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildApp } from "./app.js";
import { OWNER } from "./auth.js";

let telemetry: Telemetry;
let spans: SpanRecord[];
let app: FastifyInstance;
let seen: ({ traceId: string; spanId: string } | null)[];

beforeEach(async () => {
  spans = [];
  seen = [];
  telemetry = initTelemetry({
    serviceName: "atlas-api-test",
    spanSink: {
      write: (records) => {
        spans.push(...records);
        return Promise.resolve();
      },
    },
  });
  const projects: ProjectRepository = {
    async create(input) {
      // Work started by the handler runs inside the request span, even after awaiting.
      await new Promise((r) => setTimeout(r, 2));
      seen.push(activeTraceIds());
      await withSpan("db.insert project", {}, () => Promise.resolve());
      if (input.name === "explode") throw new Error("database exploded");
      const now = new Date().toISOString();
      return {
        id: randomUUID(),
        name: input.name,
        description: null,
        status: "draft",
        createdAt: now,
        updatedAt: now,
      } satisfies Project;
    },
    getById: () => Promise.resolve(null),
    list: () => Promise.resolve([]),
  };
  app = await buildApp({
    projects,
    readinessChecks: {},
    auth: { mode: "disabled", user: OWNER },
  });
});

afterEach(async () => {
  await app.close();
  await telemetry.shutdown();
});

describe("request tracing (ADR-014)", () => {
  it("runs the handler inside a server span and returns the trace id", async () => {
    const res = await app.inject({ method: "POST", url: "/projects", payload: { name: "Hotel" } });
    expect(res.statusCode).toBe(201);
    await telemetry.flush();

    const server = spans.find((s) => s.kind === "server");
    expect(server).toMatchObject({
      name: "POST /projects",
      status: "unset",
      attributes: { "http.request.method": "POST", "http.response.status_code": 201 },
    });
    expect(res.headers["x-trace-id"]).toBe(server?.traceId);
    expect(seen[0]?.traceId).toBe(server?.traceId);
    expect(seen[0]?.spanId).toBe(server?.spanId);
    const child = spans.find((s) => s.name === "db.insert project");
    expect(child?.parentSpanId).toBe(server?.spanId);
  });

  it("joins a caller's trace from traceparent", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      payload: { name: "Hotel" },
    });
    await telemetry.flush();
    expect(res.headers["x-trace-id"]).toBe(traceId);
    expect(spans.find((s) => s.kind === "server")?.parentSpanId).toBe("00f067aa0ba902b7");
  });

  it("does not mark client errors as failures", async () => {
    const res = await app.inject({ method: "POST", url: "/projects", payload: { name: "" } });
    expect(res.statusCode).toBe(400);
    await telemetry.flush();
    const server = spans.find((s) => s.kind === "server");
    expect(server?.status).toBe("unset");
    expect(server?.attributes["http.response.status_code"]).toBe(400);
  });

  it("marks failed requests", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "explode" },
    });
    expect(res.statusCode).toBe(500);
    await telemetry.flush();
    const server = spans.find((s) => s.kind === "server");
    expect(server?.status).toBe("error");
    expect(server?.attributes["http.response.status_code"]).toBe(500);
  });
});
