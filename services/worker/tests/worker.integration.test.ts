import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FakeCodingRuntime, FakeProvider, type FakeCodingScript } from "@atlas/agent-runtime";
import { createAgentRegistry, samplePlanOutput } from "@atlas/agents";
import type { PlannedTask } from "@atlas/contracts";
import {
  createProjectRepository,
  getAgentRun,
  getDelivery,
  getWorker,
  listAuditForTarget,
  listToolCalls,
  lockProject,
  schema,
  setProjectTemplate,
  setWorkerStatus,
  type AtlasDatabase,
} from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import {
  buildExecutionStack,
  pendingDocument,
  registerAgents,
  type ExecutionStack,
} from "@atlas/orchestrator";
import { QueueDispatcher, connectionFromUrl } from "@atlas/queue";
import { LocalFileStorage } from "@atlas/storage";
import { LOCAL_WORKSPACE_ENVIRONMENT, TemplateCatalog } from "@atlas/templates";
import { DockerBrowserRunner, LocalDockerWorkspaceProvider } from "@atlas/workspace";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AtlasWorker } from "../src/worker.js";

/**
 * Remote execution end to end (ADR-017): the API side queues work, a worker executes it. Real
 * PostgreSQL, Redis, and Docker; fake coding runtime (no model calls); an isolated queue prefix.
 */

const user = { type: "user", id: "local-user" } as const;
const ctx = { actor: user, correlationId: "it-worker" };
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const registry = createAgentRegistry({
  provider: "fake",
  model: "claude-opus-5-5",
  overrides: { "full-stack-developer": { provider: "fake-coding", model: "claude-opus-5-5" } },
});
const LIMITS = {
  cpus: 1,
  memoryMb: 512,
  pidsLimit: 128,
  tmpfsMb: 64,
  diskLimitMb: 512,
  maxCommandSeconds: 60,
  maxOutputBytes: 64 * 1024,
};
const prefix = `atlas-test-${randomUUID().slice(0, 8)}`;

let testDb: TestDatabase;
let db: AtlasDatabase;
let scratch: string;
let provider: LocalDockerWorkspaceProvider;
let dispatcher: QueueDispatcher;
let api: ExecutionStack;
let workerStack: ExecutionStack;
let worker: AtlasWorker;
let catalog: TemplateCatalog;
/** The worker's script; tests replace it. */
let script: FakeCodingScript = () => Promise.resolve({});

const devOutput = (changedFiles: string[]) => ({
  summary: "Implemented",
  status: "completed",
  deliverable: { changedFiles, commandsRun: [], knownLimitations: [] },
  deliverableRefs: [],
  decisions: [],
  assumptions: [],
  risks: [],
  acceptanceResults: [],
  followUpTasks: [],
});

async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, ms = 60_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function approvedProject(name: string) {
  const project = await createProjectRepository(db).create({ name }, ctx);
  const sample = samplePlanOutput();
  const planned: PlannedTask = {
    id: "T1",
    title: "Build T1",
    description: "Implement T1",
    suggestedRole: "full-stack-developer",
    milestoneId: "M1",
    dependsOn: [],
    acceptanceCriteria: ["T1 works"],
  };
  const requirements = pendingDocument("requirements", "Requirements", {
    summary: "s",
    requirements: sample.requirements,
  });
  const plan = pendingDocument("project_plan", "Plan", {
    summary: "s",
    requirementsDocumentId: requirements.id,
    plan: { milestones: sample.plan?.milestones, tasks: [planned] },
  });
  const stored = await api.documents.store(project.id, [requirements, plan]);
  await db.transaction(async (tx) => {
    await lockProject(tx, project.id);
    await api.documents.insert(tx, project.id, stored, null, user);
    const [run] = await tx
      .insert(schema.workflowRuns)
      .values({
        projectId: project.id,
        graphName: "test",
        threadId: randomUUID(),
        status: "completed",
      })
      .returning({ id: schema.workflowRuns.id });
    await api.tasks.createFromApprovedPlan(tx, {
      projectId: project.id,
      workflowRunId: run?.id ?? "",
      planDocumentId: plan.id,
      correlationId: "c",
    });
    await setProjectTemplate(tx, project.id, {
      templateId: "vue-marketing",
      templateVersion: catalog.get("vue-marketing")?.manifest.version ?? "",
      rationale: "test",
    });
  });
  const t1 = (await api.tasks.listTasks(project.id)).find((t) => t.planKey === "T1")!;
  return { projectId: project.id, t1 };
}

function stack(
  options: { dispatcher?: QueueDispatcher; advanceLoops?: boolean },
  agentIds: Map<string, string>,
) {
  return buildExecutionStack({
    db,
    storage: new LocalFileStorage({ rootDir: path.join(scratch, "storage") }),
    registry,
    agentIds,
    workspaceProvider: provider,
    workspace: { image: provider.image, limits: LIMITS },
    browser: new DockerBrowserRunner(),
    codingRuntime: new FakeCodingRuntime((context) => script(context)),
    qaProvider: new FakeProvider([]),
    templates: { catalog, environment: LOCAL_WORKSPACE_ENVIRONMENT },
    developer: {
      model: "claude-opus-5-5",
      effort: "high",
      runTimeoutMs: 120_000,
      projectBudgetUsd: 20,
    },
    qa: {
      model: "m",
      effort: "medium",
      maxOutputTokens: 8_000,
      projectBudgetUsd: 20,
      runTimeoutMs: 120_000,
      stepTimeoutMs: 5_000,
      caseTimeoutMs: 30_000,
      maxQaRuns: 2,
      maxFixAttempts: 1,
      scratchRoot: path.join(scratch, "qa"),
    },
    logger: silent,
    ...options,
  });
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  db = testDb.db;
  scratch = await mkdtemp(path.join(tmpdir(), "atlas-worker-"));
  provider = new LocalDockerWorkspaceProvider({ workspaceRoot: path.join(scratch, "ws") });
  catalog = await TemplateCatalog.load();
  const agentIds = await registerAgents(db, registry);
  const connection = connectionFromUrl(process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379");
  dispatcher = new QueueDispatcher(connection, { prefix });
  api = stack({ dispatcher }, agentIds);
  workerStack = stack({ advanceLoops: false }, agentIds);
  worker = new AtlasWorker({
    db,
    services: workerStack,
    registration: {
      id: `worker-${randomUUID()}`,
      name: "test-worker",
      host: "localhost",
      version: "test",
      capabilities: ["developer_run", "delivery_build"],
      heartbeatIntervalMs: 500,
    },
    connection,
    queuePrefix: prefix,
    concurrency: 1,
    cancelPollMs: 200,
    logger: silent,
  });
  await worker.start();
});

afterAll(async () => {
  await worker.stop();
  await dispatcher.close();
  for (const id of await provider.listManaged().catch(() => [])) {
    const [row] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
    if (row) await provider.destroy(id);
  }
  await testDb.destroy();
  await rm(scratch, { recursive: true, force: true });
});

describe("remote execution through the queue", () => {
  it("registers the worker with its capabilities", async () => {
    expect(await getWorker(db, worker.id)).toMatchObject({
      name: "test-worker",
      status: "active",
      capabilities: ["developer_run", "delivery_build"],
    });
  });

  it("the API queues a developer run and a delivery; the worker executes both", async () => {
    script = async ({ call }) => {
      await call("workspace.write_file", { path: "src/content/notes.md", content: "Worker\n" });
      return devOutput(["src/content/notes.md"]);
    };
    const { projectId, t1 } = await approvedProject("Queued");
    const started = await api.developer.start(t1.id, ctx);
    expect(started.status).toBe("queued");
    // Nothing runs in the API process.
    expect(api.developer.activeRuns()).toBe(0);
    await waitFor(async () => (await api.tasks.getTask(t1.id))?.status === "in_review");
    const run = await getAgentRun(db, started.agentRunId);
    expect(run).toMatchObject({ status: "completed", instanceId: worker.id });

    // Re-delivering the same job is a no-op: the run is no longer queued.
    await dispatcher.dispatch({
      kind: "developer_run",
      id: started.agentRunId,
      correlationId: "dup",
    });
    expect(await workerStack.developer.executeQueued(started.agentRunId)).toBe(false);
    const calls = await listToolCalls(db, started.agentRunId);
    expect(calls.filter((c) => c.toolName === "workspace.write_file")).toHaveLength(1);

    const delivery = await api.factory.createDelivery(projectId, { taskId: t1.id }, ctx);
    const built = await waitFor(async () => {
      const row = await getDelivery(db, delivery.id);
      return row?.status === "building" ? null : row;
    });
    expect(built).toMatchObject({ status: "ready", checksPassed: true, instanceId: worker.id });
  });

  it("cancels a run executing on the worker from the API", async () => {
    let started = false;
    script = async () => {
      started = true;
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      return devOutput([]);
    };
    const { t1 } = await approvedProject("Cancelled");
    const { agentRunId } = await api.developer.start(t1.id, ctx);
    await waitFor(() => Promise.resolve(started));
    await api.developer.cancel(agentRunId, ctx);
    const run = await waitFor(async () => {
      const current = await getAgentRun(db, agentRunId);
      return current?.status === "cancelled" ? current : null;
    }, 20_000);
    expect(run.error).toMatchObject({ failureClass: "cancelled" });
    expect((await api.tasks.getTask(t1.id))?.status).toBe("blocked");
    const audit = await listAuditForTarget(db, { targetType: "agent_run", targetId: agentRunId });
    expect(audit.map((a) => a.action)).toEqual(["agent_run.started", "agent_run.cancel_requested"]);
  });

  it("a disabled worker takes no jobs until it is enabled again", async () => {
    script = async () => Promise.resolve(devOutput([]));
    await setWorkerStatus(db, worker.id, "disabled");
    await worker.beat();
    expect(worker.state.paused).toBe(true);
    const { t1 } = await approvedProject("Paused");
    const { agentRunId } = await api.developer.start(t1.id, ctx);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await getAgentRun(db, agentRunId))?.status).toBe("queued");

    await setWorkerStatus(db, worker.id, "active");
    await worker.beat();
    await waitFor(async () => (await getAgentRun(db, agentRunId))?.status === "completed");
  });

  it("refuses job kinds it was not registered for", async () => {
    expect(await worker.handle({ kind: "qa_run", id: randomUUID(), correlationId: "x" })).toBe(
      false,
    );
    // A disabled worker defers even the kinds it runs.
    await setWorkerStatus(db, worker.id, "disabled");
    expect(
      await worker.handle({ kind: "developer_run", id: randomUUID(), correlationId: "x" }),
    ).toBe("defer");
    await setWorkerStatus(db, worker.id, "active");
  });
});
