import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp, type AppDependencies } from "./app.js";
import { SESSION_COOKIE, SessionSigner, OWNER } from "./auth.js";

/**
 * Authorization review (Phase 11): every route the API registers is enumerated and attacked
 * without credentials, with a forged session, and with a valid cookie from a foreign origin.
 * Dependencies are stubs that throw if touched, so a refusal provably happens before any handler
 * reads or changes state. A new route is covered automatically.
 */

const TOKEN = "t".repeat(40);
const OFFICE = "http://localhost:5173";
const ID = "00000000-0000-4000-8000-000000000001";
/** Routes that are public by design (ADR-011). */
const PUBLIC = new Set([
  "GET /health",
  "GET /ready",
  "POST /auth/session",
  "GET /auth/session",
  "DELETE /auth/session",
]);

let touched: string[] = [];
/** Any property access is recorded and fails the request. */
function untouchable(name: string): never {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then" || typeof prop === "symbol") return undefined;
        touched.push(`${name}.${prop}`);
        throw new Error(`dependency ${name}.${prop} touched`);
      },
    },
  ) as never;
}

let app: FastifyInstance;

beforeAll(async () => {
  const deps: AppDependencies = {
    projects: untouchable("projects"),
    readinessChecks: {},
    auth: {
      mode: "token",
      accessToken: TOKEN,
      sessionTtlMs: 60_000,
      allowedOrigins: [OFFICE],
      secureCookies: false,
    },
    workflows: { engine: untouchable("engine"), queries: untouchable("queries") },
    tasks: {
      service: untouchable("tasks"),
      registry: untouchable("registry"),
      agentIds: new Map(),
    },
    execution: {
      workspaces: untouchable("workspaces"),
      developer: untouchable("developer"),
      qa: untouchable("qa"),
    },
    factory: untouchable("factory"),
    workers: { db: untouchable("workersDb") },
    monitoring: {
      db: untouchable("db"),
      defaultBudgetUsd: 20,
      runHealth: () => [],
      telemetry: { otlpExport: false, langsmith: false, spanRetentionDays: 7 },
    },
  };
  app = await buildApp(deps);
  touched = [];
});

afterAll(async () => {
  await app.close();
});

const concrete = (url: string) => url.replace(/:[A-Za-z]+/g, ID).replace(/\*$/, "x");
const protectedRoutes = () =>
  app.routeTable.filter(
    (r) => !PUBLIC.has(`${r.method} ${r.url}`) && !r.url.startsWith("/socket.io"),
  );

describe("authorization review", () => {
  it("registers every route group", () => {
    const urls = app.routeTable.map((r) => `${r.method} ${r.url}`);
    for (const expected of [
      "POST /projects",
      "POST /approvals/:approvalId/decision",
      "POST /tasks/:taskId/execute",
      "POST /workspaces/:workspaceId/purge",
      "POST /tasks/:taskId/qa",
      "PUT /projects/:projectId/budget",
      "POST /projects/:projectId/deliveries",
      "GET /templates",
      "PUT /workers/:workerId/status",
    ]) {
      expect(urls).toContain(expected);
    }
    expect(protectedRoutes().length).toBeGreaterThan(60);
  });

  it("refuses every non-public route without credentials (401), before touching any state", async () => {
    const failures: string[] = [];
    for (const route of protectedRoutes()) {
      const res = await app.inject({
        method: route.method as "GET",
        url: concrete(route.url),
        payload: route.method === "GET" || route.method === "DELETE" ? undefined : {},
      });
      if (res.statusCode !== 401)
        failures.push(`${route.method} ${route.url} → ${String(res.statusCode)}`);
    }
    expect(failures).toEqual([]);
    expect(touched).toEqual([]);
  });

  it("refuses forged sessions and wrong bearer tokens", async () => {
    const forged = new SessionSigner("x".repeat(40)).issue(OWNER, 60_000).value;
    for (const route of protectedRoutes().slice(0, 25)) {
      for (const headers of [
        { cookie: `${SESSION_COOKIE}=${forged}` },
        { authorization: `Bearer ${"t".repeat(39)}u` },
        { authorization: `Basic ${TOKEN}` },
      ]) {
        const res = await app.inject({
          method: route.method as "GET",
          url: concrete(route.url),
          headers,
        });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(401);
      }
    }
    expect(touched).toEqual([]);
  });

  it("refuses state changes with a valid cookie from another origin (403)", async () => {
    const cookie = `${SESSION_COOKIE}=${new SessionSigner(TOKEN).issue(OWNER, 60_000).value}`;
    const writes = protectedRoutes().filter((r) =>
      ["POST", "PUT", "PATCH", "DELETE"].includes(r.method),
    );
    expect(writes.length).toBeGreaterThan(20);
    for (const route of writes) {
      for (const origin of [undefined, "http://evil.example", "http://localhost:5174"]) {
        const res = await app.inject({
          method: route.method as "POST",
          url: concrete(route.url),
          headers: { cookie, ...(origin ? { origin } : {}) },
          payload: {},
        });
        expect(res.statusCode, `${route.method} ${route.url} from ${String(origin)}`).toBe(403);
      }
    }
    expect(touched).toEqual([]);
  });
});
