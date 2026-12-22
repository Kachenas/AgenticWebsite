import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FakeCodingRuntime,
  FakeProvider,
  tracedCodingRuntime,
  tracedProvider,
} from "@atlas/agent-runtime";
import { createAgentRegistry, sampleDeveloperScript, samplePlanOutput } from "@atlas/agents";
import {
  evaluationRunDetailSchema,
  evaluationRunSchema,
  monitoringOverviewSchema,
  projectBudgetSchema,
  taskTraceSchema,
  traceSchema,
  workflowRunSchema,
  type Trace,
} from "@atlas/contracts";
import {
  createAgentRun,
  createProjectRepository,
  insertSpans,
  listAuditForTarget,
  lockProject,
  recordModelUsage,
  schema,
  transitionAgentRun,
  upsertHeartbeats,
} from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import { SUITES, runSuite, storeSuiteResult } from "@atlas/evaluations";
import {
  HeartbeatRegistry,
  INSTANCE_ID,
  initTelemetry,
  type Telemetry,
} from "@atlas/observability";
import {
  DeveloperExecutionService,
  DocumentStore,
  RunMonitor,
  TaskService,
  WorkflowEngine,
  WorkspaceService,
  createCheckpointer,
  pendingDocument,
  registerAgents,
  type Checkpointer,
} from "@atlas/orchestrator";
import { LocalFileStorage } from "@atlas/storage";
import { LocalDockerWorkspaceProvider } from "@atlas/workspace";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { OWNER } from "../src/auth.js";
import { fakeDemoReply } from "../src/planning/providers.js";
import { WorkflowQueries } from "../src/workflows/queries.js";

/**
 * Phase 9 acceptance (ADR-014), against PostgreSQL and real Docker workspaces with offline
 * providers (no model calls): traces across API → workflow/worker → agent → tool calls, budget
 * exhaustion, heartbeats and stuck runs, and stored, repeatable evaluations.
 */

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const user = { type: "user", id: "owner" } as const;
const registry = createAgentRegistry({
  provider: "fake",
  model: "claude-opus-5-5",
  overrides: { "full-stack-developer": { provider: "fake-coding", model: "claude-opus-5-5" } },
});

let testDb: TestDatabase;
let telemetry: Telemetry;
let storageRoot: string;
let workspaceRoot: string;
let app: FastifyInstance;
let checkpointer: Checkpointer;
let engine: WorkflowEngine;
let developer: DeveloperExecutionService;
let provider: LocalDockerWorkspaceProvider;
let documents: DocumentStore;
let tasks: TaskService;
let monitor: RunMonitor;
let agentIds: Map<string, string>;

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  telemetry = initTelemetry({
    serviceName: "atlas-api-it",
    spanSink: { write: (records) => insertSpans(testDb.db, records) },
  });
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-obs-"));
  workspaceRoot = await mkdtemp(path.join(tmpdir(), "atlas-obs-ws-"));
  agentIds = await registerAgents(testDb.db, registry);
  checkpointer = await createCheckpointer(testDb.connectionString);
  documents = new DocumentStore(testDb.db, new LocalFileStorage({ rootDir: storageRoot }));
  tasks = new TaskService(testDb.db, documents, registry);
  engine = new WorkflowEngine({
    db: testDb.db,
    documents,
    tasks,
    checkpointer: checkpointer.saver,
    provider: tracedProvider(new FakeProvider([], { fallback: fakeDemoReply })),
    agentId: agentIds.get("project-manager") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      maxOutputTokens: 1_024,
      runTimeoutMs: 10_000,
      projectBudgetUsd: 20,
    },
    logger: silent,
  });
  provider = new LocalDockerWorkspaceProvider({ workspaceRoot });
  const workspaces = new WorkspaceService(
    testDb.db,
    provider,
    {
      image: provider.image,
      limits: {
        cpus: 1,
        memoryMb: 512,
        pidsLimit: 128,
        tmpfsMb: 64,
        diskLimitMb: 512,
        maxCommandSeconds: 30,
        maxOutputBytes: 16_384,
      },
    },
    silent,
  );
  developer = new DeveloperExecutionService({
    db: testDb.db,
    documents,
    tasks,
    registry,
    workspaces,
    runtime: tracedCodingRuntime(new FakeCodingRuntime(sampleDeveloperScript)),
    agentId: agentIds.get("full-stack-developer") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      runTimeoutMs: 60_000,
      projectBudgetUsd: 20,
    },
    logger: silent,
  });
  monitor = new RunMonitor({
    db: testDb.db,
    logger: silent,
    intervalMs: 60_000,
    stallAfterMs: 10 * 60_000,
    spanRetentionMs: 0,
  });
  app = await buildApp({
    auth: { mode: "disabled", user: OWNER },
    projects: createProjectRepository(testDb.db),
    readinessChecks: {},
    workflows: { engine, queries: new WorkflowQueries(testDb.db, documents) },
    tasks: { service: tasks, registry, agentIds },
    execution: { workspaces, developer },
    monitoring: {
      db: testDb.db,
      defaultBudgetUsd: 20,
      runHealth: () =>
        monitor.findings().map((f) => ({
          ...f,
          lastActivityAt: f.lastActivityAt?.toISOString() ?? null,
        })),
      telemetry: { otlpExport: false, langsmith: false, spanRetentionDays: 7 },
    },
  });
});

afterAll(async () => {
  await developer.shutdown();
  await engine.shutdown();
  await app.close();
  await telemetry.shutdown();
  await checkpointer.close();
  for (const { id } of await testDb.db
    .select({ id: schema.workspaces.id })
    .from(schema.workspaces)) {
    await provider.destroy(id);
  }
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
  await rm(workspaceRoot, { recursive: true, force: true });
});

async function newProject(name: string): Promise<string> {
  const project = await createProjectRepository(testDb.db).create(
    { name },
    { actor: user, correlationId: "c" },
  );
  return project.id;
}

async function projectWithDeveloperTask() {
  const projectId = await newProject("Traced hotel");
  const sample = samplePlanOutput();
  const requirements = pendingDocument("requirements", "Requirements", {
    summary: "s",
    requirements: sample.requirements,
  });
  const plan = pendingDocument("project_plan", "Plan", {
    summary: "s",
    requirementsDocumentId: requirements.id,
    plan: {
      milestones: sample.plan?.milestones,
      tasks: [
        {
          id: "T1",
          title: "Build the home page",
          description: "Hero and contact",
          suggestedRole: "full-stack-developer",
          milestoneId: "M1",
          dependsOn: [],
          acceptanceCriteria: ["Home page renders"],
        },
      ],
    },
  });
  const stored = await documents.store(projectId, [requirements, plan]);
  await testDb.db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    await documents.insert(tx, projectId, stored, null, user);
    const [run] = await tx
      .insert(schema.workflowRuns)
      .values({ projectId, graphName: "test", threadId: randomUUID(), status: "completed" })
      .returning({ id: schema.workflowRuns.id });
    await tasks.createFromApprovedPlan(tx, {
      projectId,
      workflowRunId: run?.id ?? "",
      planDocumentId: plan.id,
      correlationId: "c",
    });
  });
  const [task] = await tasks.listTasks(projectId);
  return { projectId, taskId: task?.id ?? "" };
}

async function waitFor(check: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out");
}

const names = (trace: Trace) => trace.spans.map((s) => s.name);

describe("tracing (ADR-014)", () => {
  it("traces a task from the API request through the agent run and runtime to every tool call", async () => {
    const { projectId, taskId } = await projectWithDeveloperTask();
    expect(
      (await app.inject({ method: "POST", url: `/projects/${projectId}/workspaces` })).statusCode,
    ).toBe(201);

    const started = await app.inject({ method: "POST", url: `/tasks/${taskId}/execute` });
    expect(started.statusCode).toBe(202);
    const traceId = String(started.headers["x-trace-id"]);
    await developer.idle();
    await telemetry.flush();

    const body = taskTraceSchema.parse(
      (await app.inject({ method: "GET", url: `/tasks/${taskId}/trace` })).json(),
    );
    const trace = body.traces.find((t) => t.traceId === traceId);
    if (!trace) throw new Error("execute trace not found");
    const spanNames = names(trace);
    expect(spanNames).toContain("POST /tasks/:taskId/execute");
    expect(spanNames).toContain("agent.run full-stack-developer");
    expect(spanNames).toContain("coding.run claude-opus-5-5");
    const tools = trace.spans.filter((s) => s.name.startsWith("tool workspace."));
    expect(tools.length).toBeGreaterThan(2);

    // Parent chain: tool → coding run → agent run → request.
    const byId = new Map(trace.spans.map((s) => [s.spanId, s]));
    const chain: string[] = [];
    let cursor = tools[0];
    while (cursor) {
      chain.push(cursor.name.split(" ")[0] ?? "");
      cursor = cursor.parentSpanId ? byId.get(cursor.parentSpanId) : undefined;
    }
    expect(chain).toEqual(["tool", "agent.run", "POST"]);
    expect(tools[0]?.attributes).toMatchObject({
      "atlas.task_id": taskId,
      "atlas.project_id": projectId,
    });

    // The durable records carry the same trace.
    const [run] = await testDb.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.taskId, taskId));
    expect(run?.traceId).toBe(traceId);
    expect(run?.instanceId).toBe(INSTANCE_ID);
    const calls = await testDb.db
      .select()
      .from(schema.toolCalls)
      .where(eq(schema.toolCalls.agentRunId, run?.id ?? ""));
    expect(calls.length).toBe(tools.length);
    for (const call of calls) {
      expect(call.traceId).toBe(traceId);
      expect(byId.has(call.spanId ?? "")).toBe(true);
    }
  });

  it("traces a planning workflow from the request through graph steps to the model call", async () => {
    const projectId = await newProject("Traced plan");
    const res = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/workflows`,
      payload: { brief: "A portfolio site for a photographer with a gallery and contact form." },
    });
    expect(res.statusCode).toBe(202);
    const workflow = workflowRunSchema.parse(res.json());
    await waitFor(async () => {
      const [row] = await testDb.db
        .select({ status: schema.workflowRuns.status })
        .from(schema.workflowRuns)
        .where(eq(schema.workflowRuns.id, workflow.id));
      return row?.status === "waiting";
    });
    await telemetry.flush();
    const trace = traceSchema.parse(
      (
        await app.inject({ method: "GET", url: `/traces/${String(res.headers["x-trace-id"])}` })
      ).json(),
    );
    const spanNames = names(trace);
    for (const expected of [
      "POST /projects/:projectId/workflows",
      "workflow.segment project-planning",
      "workflow.node analyze",
      "agent.run project-manager",
      "model.call claude-opus-5-5",
    ])
      expect(spanNames).toContain(expected);
    // Waiting for a human is not an error.
    expect(trace.spans.filter((s) => s.status === "error")).toEqual([]);
    const model = trace.spans.find((s) => s.name.startsWith("model.call"));
    expect(model?.attributes).toMatchObject({ "gen_ai.system": "fake" });
    expect(JSON.stringify(trace)).not.toContain("photographer");

    const [row] = await testDb.db
      .select({ traceparent: schema.workflowRuns.traceparent })
      .from(schema.workflowRuns)
      .where(eq(schema.workflowRuns.id, workflow.id));
    expect(row?.traceparent).toContain(trace.traceId);
  });
});

describe("budgets (ADR-014)", () => {
  it("attributes spend to the project and stops new work predictably once exhausted", async () => {
    const { projectId, taskId } = await projectWithDeveloperTask();
    const initial = projectBudgetSchema.parse(
      (await app.inject({ method: "GET", url: `/projects/${projectId}/budget` })).json(),
    );
    expect(initial).toMatchObject({
      limitUsd: 20,
      source: "default",
      spentUsd: 0,
      exhausted: false,
    });

    const set = await app.inject({
      method: "PUT",
      url: `/projects/${projectId}/budget`,
      payload: { limitUsd: 0.5 },
    });
    expect(projectBudgetSchema.parse(set.json())).toMatchObject({
      limitUsd: 0.5,
      source: "project",
    });
    const audit = await listAuditForTarget(testDb.db, {
      targetType: "project",
      targetId: projectId,
    });
    expect(audit.map((a) => a.action)).toContain("project.budget_changed");

    // Spend recorded against a run of this project: 0.42 priced + one unpriced call.
    const run = await createAgentRun(testDb.db, {
      agentId: agentIds.get("project-manager") ?? "",
      projectId,
      provider: "fake",
      model: "claude-opus-5-5",
      promptVersion: "p",
      correlationId: "c",
      input: {},
    });
    await transitionAgentRun(testDb.db, run.id, ["queued"], "completed", { endedAt: new Date() });
    const usage = (cost: number | null) => ({
      agentRunId: run.id,
      projectId,
      provider: "fake",
      model: "claude-opus-5-5",
      requestedModel: "claude-opus-5-5",
      purpose: "generate",
      succeeded: true,
      inputTokens: 1_000,
      outputTokens: 500,
      estimatedCostUsd: cost,
      pricingVersion: "test-2026",
    });
    await recordModelUsage(testDb.db, [usage(0.42), usage(null)]);
    const warned = projectBudgetSchema.parse(
      (await app.inject({ method: "GET", url: `/projects/${projectId}/budget` })).json(),
    );
    expect(warned).toMatchObject({
      spentUsd: 0.42,
      warning: true,
      exhausted: false,
      unpricedCalls: 1,
      pricingVersions: ["test-2026"],
    });

    await recordModelUsage(testDb.db, [usage(0.1)]);
    for (const request of [
      {
        method: "POST" as const,
        url: `/projects/${projectId}/workflows`,
        payload: { brief: "x".repeat(40) },
      },
      { method: "POST" as const, url: `/tasks/${taskId}/execute` },
    ]) {
      const refused = await app.inject(request);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<{ error: { code: string } }>().error.code).toBe("budget_exceeded");
    }
    const exhausted = projectBudgetSchema.parse(
      (await app.inject({ method: "GET", url: `/projects/${projectId}/budget` })).json(),
    );
    expect(exhausted).toMatchObject({ exhausted: true, remainingUsd: 0 });

    // Raising the budget (owner action) lets work start again.
    await app.inject({
      method: "PUT",
      url: `/projects/${projectId}/budget`,
      payload: { limitUsd: null },
    });
    const restored = projectBudgetSchema.parse(
      (await app.inject({ method: "GET", url: `/projects/${projectId}/budget` })).json(),
    );
    expect(restored).toMatchObject({ source: "default", exhausted: false });
  });
});

describe("heartbeats and stuck runs (ADR-014)", () => {
  it("shows stale components, fails orphaned runs, and reports stalled runs once", async () => {
    // This process beats; a crashed process stopped beating long ago.
    const registry = new HeartbeatRegistry(
      { write: (rows) => upsertHeartbeats(testDb.db, rows) },
      INSTANCE_ID,
      1_000,
    );
    registry.register("api", () => ({ status: "ok" }));
    registry.register("qa-executor", () => ({
      status: "degraded",
      details: { error: "browser image missing" },
    }));
    await registry.beat();
    const deadInstance = randomUUID();
    const longAgo = new Date(Date.now() - 3_600_000);
    await upsertHeartbeats(testDb.db, [
      {
        component: "developer-executor",
        instanceId: deadInstance,
        host: "old-host",
        pid: 1,
        status: "ok",
        details: {},
        startedAt: longAgo,
        beatAt: new Date(Date.now() - 60_000),
        intervalMs: 1_000,
      },
    ]);

    const run = async (instanceId: string, name: string) => {
      const projectId = await newProject(name);
      const created = await createAgentRun(testDb.db, {
        agentId: agentIds.get("full-stack-developer") ?? "",
        projectId,
        provider: "fake",
        model: "m",
        promptVersion: "p",
        correlationId: "c",
        input: {},
        instanceId,
      });
      await transitionAgentRun(testDb.db, created.id, ["queued"], "working", {
        startedAt: longAgo,
      });
      return created.id;
    };
    const orphan = await run(deadInstance, "Orphaned");
    const stalled = await run(INSTANCE_ID, "Stalled");
    await testDb.db
      .update(schema.agentRuns)
      .set({ lastActivityAt: longAgo })
      .where(eq(schema.agentRuns.id, stalled));

    const findings = await monitor.check();
    expect(findings.map((f) => [f.runId, f.reason]).sort()).toEqual(
      [
        [orphan, "orphaned"],
        [stalled, "stalled"],
      ].sort(),
    );
    await monitor.check(); // a second pass reports nothing new

    const [orphanRow] = await testDb.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, orphan));
    expect(orphanRow).toMatchObject({ status: "failed" });
    expect(orphanRow?.error).toMatchObject({ code: "orphaned", retryable: true });
    expect(
      (await listAuditForTarget(testDb.db, { targetType: "agent_run", targetId: orphan })).map(
        (a) => a.action,
      ),
    ).toContain("agent_run.orphaned");
    const [stalledRow] = await testDb.db
      .select({ status: schema.agentRuns.status })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, stalled));
    expect(stalledRow?.status).toBe("working"); // reported, not touched
    const stallEvents = await testDb.db
      .select()
      .from(schema.agentEvents)
      .where(
        and(
          eq(schema.agentEvents.agentRunId, stalled),
          eq(schema.agentEvents.eventType, "agent.stalled"),
        ),
      );
    expect(stallEvents).toHaveLength(1);

    const overview = monitoringOverviewSchema.parse(
      (await app.inject({ method: "GET", url: "/monitoring/overview" })).json(),
    );
    const component = (name: string, instance: string) =>
      overview.components.find((c) => c.component === name && c.instanceId === instance);
    expect(component("api", INSTANCE_ID)).toMatchObject({ status: "ok", freshness: "fresh" });
    expect(component("qa-executor", INSTANCE_ID)).toMatchObject({
      status: "degraded",
      details: { error: "browser image missing" },
    });
    expect(component("developer-executor", deadInstance)).toMatchObject({ freshness: "stale" });
    expect(overview.runHealth.map((r) => r.runId)).toEqual([stalled]);
    expect(overview.queue.activeRuns).toBeGreaterThanOrEqual(1);
    expect(
      overview.agents.find((a) => a.agentKey === "full-stack-developer")?.total,
    ).toBeGreaterThan(0);
    expect(overview.tools.some((t) => t.toolName.startsWith("workspace."))).toBe(true);
    expect(overview.recentTraces.length).toBeGreaterThan(0);

    await registry.stop();
    const after = monitoringOverviewSchema.parse(
      (await app.inject({ method: "GET", url: "/monitoring/overview" })).json(),
    );
    expect(after.components.find((c) => c.component === "api")).toMatchObject({
      status: "stopped",
    });
  });
});

describe("evaluations (ADR-014)", () => {
  it("stores evaluation results, and repeated runs match exactly", async () => {
    const ids: Record<string, string[]> = {};
    for (let i = 0; i < 2; i++) {
      for (const suite of SUITES) {
        const result = await runSuite(suite, { mode: "replay", model: "claude-opus-5-5" });
        const stored = await storeSuiteResult(testDb.db, result);
        (ids[suite.id] ??= []).push(stored.id);
      }
    }
    const listed = (await app.inject({ method: "GET", url: "/evaluations?limit=10" })).json<{
      items: unknown[];
    }>();
    const runs = listed.items.map((r) => evaluationRunSchema.parse(r));
    expect(runs).toHaveLength(4);
    for (const suite of SUITES) {
      const forSuite = runs.filter((r) => r.suite === suite.id);
      expect(new Set(forSuite.map((r) => r.fingerprint)).size).toBe(1);
      expect(forSuite.every((r) => r.passedCount === r.caseCount && r.mode === "replay")).toBe(
        true,
      );
    }
    const detail = evaluationRunDetailSchema.parse(
      (
        await app.inject({
          method: "GET",
          url: `/evaluations/${ids["eval.project-manager.v1"]?.[0] ?? ""}`,
        })
      ).json(),
    );
    expect(detail.results.map((r) => r.caseId)).toContain("prompt-injection-brief");
    expect(detail.results.every((r) => r.checks.length > 0)).toBe(true);
  });
});
