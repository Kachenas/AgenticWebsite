import { createAgentRegistry } from "@atlas/agents";
import { SOCKET_EVENTS, atlasEventSchema, type AtlasEvent } from "@atlas/contracts";
import {
  createAgentRun,
  createProjectRepository,
  listStreamEventsAfter,
  maxEventSequences,
} from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import { DocumentStore, registerAgents } from "@atlas/orchestrator";
import { LocalFileStorage } from "@atlas/storage";
import type { FastifyInstance } from "fastify";
import { io, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { SESSION_COOKIE } from "../src/auth.js";
import { WorkflowQueries } from "../src/workflows/queries.js";

/** Realtime over a real socket and database (ADR-012), with token authentication (ADR-011). */

const TOKEN = "r".repeat(40);
const OFFICE = "http://127.0.0.1:5173";
let testDb: TestDatabase;
let app: FastifyInstance;
let base: string;
let agentId: string;
const sockets: Socket[] = [];

function connect(
  options: { token?: string; cookie?: string; origin?: string } = {},
): Promise<Socket> {
  const socket = io(base, {
    path: "/socket.io",
    transports: ["websocket"],
    reconnection: false,
    ...(options.token ? { auth: { token: options.token } } : {}),
    extraHeaders: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
    },
  });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.on("connect", () => {
      resolve(socket);
    });
    socket.on("connect_error", (error) => {
      reject(error);
    });
  });
}

function nextEvent(socket: Socket, predicate: (e: AtlasEvent) => boolean): Promise<AtlasEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("no event within 5s"));
    }, 5_000);
    socket.on(SOCKET_EVENTS.event, (raw: unknown) => {
      const event = atlasEventSchema.parse(raw);
      if (predicate(event)) {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  const registry = createAgentRegistry({ provider: "fake", model: "m" });
  agentId = (await registerAgents(testDb.db, registry)).get("project-manager") ?? "";
  const documents = new DocumentStore(
    testDb.db,
    new LocalFileStorage({ rootDir: "/tmp/atlas-unused" }),
  );
  app = await buildApp({
    projects: createProjectRepository(testDb.db),
    readinessChecks: {},
    workflows: { engine: {} as never, queries: new WorkflowQueries(testDb.db, documents) },
    auth: {
      mode: "token",
      accessToken: TOKEN,
      sessionTtlMs: 60_000,
      allowedOrigins: [OFFICE],
      secureCookies: false,
    },
    realtime: {
      source: {
        maxSequences: () => maxEventSequences(testDb.db),
        eventsAfter: (stream, after, limit) =>
          listStreamEventsAfter(testDb.db, stream, after, limit),
      },
      options: { intervalMs: 50 },
    },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${String(typeof address === "object" && address ? address.port : 0)}`;
});

afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await app.close();
  await testDb.destroy();
});

describe("realtime gateway", () => {
  it("refuses unauthenticated sockets and sessions from foreign origins", async () => {
    await expect(connect()).rejects.toThrow(/unauthorized/);
    await expect(connect({ token: "wrong" })).rejects.toThrow(/unauthorized/);
    const login = await app.inject({
      method: "POST",
      url: "/auth/session",
      headers: { origin: OFFICE },
      payload: { token: TOKEN },
    });
    const cookie = `${SESSION_COOKIE}=${login.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? ""}`;
    await expect(connect({ cookie, origin: "https://evil.example" })).rejects.toThrow(
      /unauthorized/,
    );
    const office = await connect({ cookie, origin: OFFICE });
    expect(office.connected).toBe(true);
  });

  it("notifies authenticated sockets of committed changes, and the timeline agrees", async () => {
    const socket = await connect({ token: TOKEN });
    const project = await createProjectRepository(testDb.db).create(
      { name: "Realtime" },
      { actor: { type: "user", id: "owner" }, correlationId: "c" },
    );
    const pending = nextEvent(socket, (e) => e.projectId === project.id);
    const run = await createAgentRun(testDb.db, {
      agentId,
      projectId: project.id,
      provider: "fake",
      model: "m",
      promptVersion: "v",
      correlationId: "rt-1",
      input: {},
    });
    const event = await pending;
    expect(event).toMatchObject({
      stream: "agent",
      eventType: "agent.status_changed",
      projectId: project.id,
      subject: { type: "agent_run", id: run.id },
      correlationId: "rt-1",
    });

    const timeline = await app.inject({
      method: "GET",
      url: `/projects/${project.id}/events`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(timeline.statusCode).toBe(200);
    expect(timeline.json<{ items: AtlasEvent[] }>().items.map((e) => e.eventId)).toContain(
      event.eventId,
    );
  });

  it("requires authentication for the dashboard read models", async () => {
    for (const url of ["/approvals", "/agents/project-manager/runs", "/projects"]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      expect(
        (await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } }))
          .statusCode,
      ).toBe(200);
    }
  });
});
