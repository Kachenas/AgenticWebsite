import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { FakeCodingRuntime, FakeProvider } from "@atlas/agent-runtime";
import { createAgentRegistry, sampleDeveloperScript } from "@atlas/agents";
import {
  createProjectRepository,
  insertSpans,
  listStreamEventsAfter,
  maxEventSequences,
  registerWorker,
  upsertHeartbeats,
} from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import {
  DeveloperExecutionService,
  DocumentStore,
  TaskService,
  WebsiteFactory,
  WorkflowEngine,
  WorkspaceService,
  createCheckpointer,
  registerAgents,
  type Checkpointer,
} from "@atlas/orchestrator";
import {
  HeartbeatRegistry,
  INSTANCE_ID,
  initTelemetry,
  withoutRoutineReads,
  type Telemetry,
} from "@atlas/observability";
import { LocalFileStorage } from "@atlas/storage";
import { LOCAL_WORKSPACE_ENVIRONMENT, TemplateCatalog } from "@atlas/templates";
import { DockerBrowserRunner, LocalDockerWorkspaceProvider } from "@atlas/workspace";
import type { FastifyInstance } from "fastify";
import { build, preview, type PreviewServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { fakeDemoReply } from "../src/planning/providers.js";
import { WorkflowQueries } from "../src/workflows/queries.js";

/**
 * Phase 7 end to end: the built office in a real Chromium (QA browser image), against the real
 * API (PostgreSQL, token auth, realtime) with the offline planning provider. No model calls.
 */

const run = promisify(execFile);
const OFFICE_DIR = fileURLToPath(new URL("../../../apps/office/", import.meta.url));
const FLOW = fileURLToPath(new URL("./e2e/", import.meta.url));
const TOKEN = "e".repeat(48);
const PREVIEW_PORT = 4180;
const OFFICE_ORIGIN = `http://host.docker.internal:${String(PREVIEW_PORT)}`;

let testDb: TestDatabase;
let telemetry: Telemetry;
let heartbeats: HeartbeatRegistry;
let storageRoot: string;
let outDir: string;
let checkpointer: Checkpointer;
let engine: WorkflowEngine;
let developer: DeveloperExecutionService;
let app: FastifyInstance;
let office: PreviewServer;
let control: Server;
let controlPort = 0;
let paused = false;

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  telemetry = initTelemetry({
    serviceName: "atlas-api-e2e",
    spanSink: withoutRoutineReads({ write: (records) => insertSpans(testDb.db, records) }),
  });
  heartbeats = new HeartbeatRegistry(
    { write: (rows) => upsertHeartbeats(testDb.db, rows) },
    INSTANCE_ID,
    5_000,
  );
  heartbeats.register("api", () => ({ status: "ok" }));
  heartbeats.register("workflow-engine", () => ({ status: "ok" }));
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-e2e-docs-"));
  outDir = await mkdtemp(path.join(tmpdir(), "atlas-e2e-out-"));
  const registry = createAgentRegistry({ provider: "fake", model: "claude-opus-5-5" });
  const agentIds = await registerAgents(testDb.db, registry);
  checkpointer = await createCheckpointer(testDb.connectionString);
  const documents = new DocumentStore(testDb.db, new LocalFileStorage({ rootDir: storageRoot }));
  const tasks = new TaskService(testDb.db, documents, registry);
  // Website templates (ADR-015): the plan selects one; no workspace is started in this flow.
  const templates = {
    catalog: await TemplateCatalog.load(),
    environment: LOCAL_WORKSPACE_ENVIRONMENT,
  };
  const workspaceProvider = new LocalDockerWorkspaceProvider({
    workspaceRoot: path.join(storageRoot, "workspaces"),
  });
  const workspaces = new WorkspaceService(testDb.db, workspaceProvider, {
    image: workspaceProvider.image,
    limits: {
      cpus: 1,
      memoryMb: 512,
      pidsLimit: 128,
      tmpfsMb: 64,
      diskLimitMb: 512,
      maxCommandSeconds: 30,
      maxOutputBytes: 16_384,
    },
  });
  const factory = new WebsiteFactory({
    db: testDb.db,
    documents,
    storage: new LocalFileStorage({ rootDir: storageRoot }),
    workspaces,
    templates,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  // Execution routes (workspaces, tool calls, run cancel) with the offline coding runtime; no
  // developer run is started in this flow.
  developer = new DeveloperExecutionService({
    db: testDb.db,
    documents,
    tasks,
    registry,
    workspaces,
    runtime: new FakeCodingRuntime(sampleDeveloperScript),
    agentId: agentIds.get("full-stack-developer") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      runTimeoutMs: 60_000,
      projectBudgetUsd: 20,
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  engine = new WorkflowEngine({
    db: testDb.db,
    documents,
    tasks,
    checkpointer: checkpointer.saver,
    provider: new FakeProvider([], {
      fallback: fakeDemoReply,
      delayMs: 300,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
    agentId: agentIds.get("project-manager") ?? "",
    templates,
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      maxOutputTokens: 32_000,
      runTimeoutMs: 60_000,
      projectBudgetUsd: 20,
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  app = await buildApp({
    projects: createProjectRepository(testDb.db),
    readinessChecks: {},
    workflows: { engine, queries: new WorkflowQueries(testDb.db, documents) },
    tasks: { service: tasks, registry, agentIds },
    execution: { workspaces, developer },
    factory,
    // Inline mode (no queue): the Workers page lists registered workers only.
    workers: { db: testDb.db },
    auth: {
      mode: "token",
      accessToken: TOKEN,
      sessionTtlMs: 3_600_000,
      allowedOrigins: [OFFICE_ORIGIN],
      secureCookies: false,
    },
    monitoring: {
      db: testDb.db,
      defaultBudgetUsd: 20,
      runHealth: () => [],
      telemetry: { otlpExport: false, langsmith: false, spanRetentionDays: 7 },
    },
    realtime: {
      source: {
        maxSequences: () => maxEventSequences(testDb.db),
        eventsAfter: (stream, after, limit) =>
          listStreamEventsAfter(testDb.db, stream, after, limit),
      },
      options: { intervalMs: 100 },
    },
  });
  await registerWorker(testDb.db, {
    id: "e2e-worker",
    name: "e2e worker",
    host: "e2e-host",
    version: "0.0.0",
    capabilities: ["developer_run", "qa_run"],
    heartbeatIntervalMs: 10_000,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  heartbeats.start();
  const address = app.server.address();
  const apiPort = typeof address === "object" && address ? address.port : 0;

  // Test control: simulate a connectivity loss during which events are not published.
  const realtime = app.realtime;
  if (!realtime) throw new Error("realtime is not enabled");
  realtime.gateway.io.use((_socket, next) => {
    next(paused ? new Error("paused") : undefined);
  });
  control = createServer((req, res) => {
    void (async () => {
      if (req.url === "/pause") {
        paused = true;
        await realtime.publisher.stop();
        for (const socket of realtime.gateway.io.sockets.sockets.values()) socket.conn.close();
      } else if (req.url === "/resume") {
        await realtime.publisher.start();
        paused = false;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ paused }));
    })();
  });
  await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
  const controlAddress = control.address();
  controlPort = typeof controlAddress === "object" && controlAddress ? controlAddress.port : 0;

  // Build the office and serve it with the same proxy the developer setup uses.
  process.env["ATLAS_API_URL"] = `http://127.0.0.1:${String(apiPort)}`;
  await build({
    root: OFFICE_DIR,
    configFile: path.join(OFFICE_DIR, "vite.config.ts"),
    logLevel: "warn",
  });
  office = await preview({
    root: OFFICE_DIR,
    configFile: path.join(OFFICE_DIR, "vite.config.ts"),
    logLevel: "warn",
    preview: {
      port: PREVIEW_PORT,
      strictPort: true,
      host: "127.0.0.1",
      allowedHosts: ["host.docker.internal"],
    },
  });
  await new DockerBrowserRunner().ensureImage();
});

afterAll(async () => {
  await heartbeats.stop();
  await telemetry.shutdown();
  await office.close();
  await new Promise<void>((resolve) => {
    control.close(() => {
      resolve();
    });
  });
  await engine.shutdown();
  await developer.shutdown();
  await app.close();
  await checkpointer.close();
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
  // ATLAS_E2E_KEEP=1 keeps the screenshots for inspection.
  if (process.env["ATLAS_E2E_KEEP"] === "1") process.stdout.write(`e2e screenshots: ${outDir}\n`);
  else await rm(outDir, { recursive: true, force: true });
});

describe("Atlas Office in a real browser", () => {
  it("keeps three.js out of the dashboard's entry bundle", async () => {
    const html = await readFile(path.join(OFFICE_DIR, "dist/index.html"), "utf8");
    const entries = [...html.matchAll(/assets\/[^"]+\.js/g)].map((m) => m[0]);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(await readFile(path.join(OFFICE_DIR, "dist", entry), "utf8")).not.toContain(
        "WebGLRenderer",
      );
    }
  });

  it("runs the first project flow, stays live, and recovers after reconnecting", async () => {
    const image = new DockerBrowserRunner().image;
    let stdout: string;
    try {
      ({ stdout } = await run(
        "docker",
        [
          "run",
          "--rm",
          "--user",
          "pwuser",
          "--mount",
          `type=bind,source=${FLOW},target=/e2e,readonly`,
          "--mount",
          `type=bind,source=${outDir},target=/out`,
          "--env",
          `BASE_URL=${OFFICE_ORIGIN}`,
          "--env",
          `CONTROL_URL=http://host.docker.internal:${String(controlPort)}`,
          "--env",
          `TOKEN=${TOKEN}`,
          image,
          "node",
          "/e2e/office-flow.mjs",
        ],
        { timeout: 240_000, maxBuffer: 4 * 1024 * 1024 },
      ));
    } catch (error) {
      stdout = (error as { stdout?: string }).stdout ?? "";
    }
    const result = JSON.parse(stdout || "{}") as {
      ok?: boolean;
      steps?: string[];
      error?: string;
      perf?: { fps: number; frameMsP95: number; drawCalls: number; readyMs: number } | null;
    };
    expect(result.error ?? null).toBeNull();
    expect(result.steps).toEqual([
      "signed in; live connection online",
      "project created; brief submitted",
      "clarifications answered",
      "plan approved; tasks shown",
      "task statuses match the API",
      "live update without reload",
      "recovered after reconnect by re-fetching state",
      "activity timeline",
      "approval inbox and history; agent directory; run details",
      "anonymous approval decision refused (401)",
      "3D office loaded lazily; every agent placed",
      "agents sit in their role's room",
      "clicking an avatar shows its agent and current run",
      "avatar state follows backend runs",
      "performance measured",
      "3D asset failure falls back to the floor plan",
      "monitoring: components, budgets, and a request trace",
      "website template chosen with the plan; catalog shown",
      "planning cancelled from the project; brief form returns; workspace tab",
      "workers: inline mode explained; worker disabled and re-enabled",
      "brand opens the holographic landing; call to action opens the office",
      "signed out",
    ]);
    expect(await readdir(outDir)).toEqual(
      expect.arrayContaining(["plan-review.png", "activity.png", "office.png", "hero.png"]),
    );
    // Software-rendered WebGL in a container: a floor, not the target-machine figure (ADR-013).
    process.stdout.write(`office perf (container, SwiftShader): ${JSON.stringify(result.perf)}\n`);
    expect(result.perf?.fps).toBeGreaterThan(0);
    expect(result.perf?.drawCalls).toBeLessThan(150);
  });
});
