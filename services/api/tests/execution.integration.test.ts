import { randomUUID } from "node:crypto";
import { OWNER } from "../src/auth.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FakeCodingRuntime, FakeProvider } from "@atlas/agent-runtime";
import { createAgentRegistry, sampleDeveloperScript, samplePlanOutput } from "@atlas/agents";
import {
  agentRunSchema,
  apiErrorSchema,
  artifactSchema,
  defectSchema,
  qaExecutionSchema,
  taskExecutionSchema,
  taskSchema,
  toolCallSchema,
  workspaceDetailSchema,
  workspaceSchema,
} from "@atlas/contracts";
import { createProjectRepository, lockProject, schema } from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import {
  DeveloperExecutionService,
  DocumentStore,
  QaService,
  TaskService,
  WorkflowEngine,
  WorkspaceService,
  createCheckpointer,
  pendingDocument,
  registerAgents,
  type Checkpointer,
} from "@atlas/orchestrator";
import { LocalFileStorage } from "@atlas/storage";
import { DockerBrowserRunner, LocalDockerWorkspaceProvider } from "@atlas/workspace";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { createQaModelProvider } from "../src/planning/providers.js";
import { WorkflowQueries } from "../src/workflows/queries.js";

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const user = { type: "user", id: "local-user" } as const;
const registry = createAgentRegistry({
  provider: "fake",
  model: "claude-opus-5-5",
  overrides: { "full-stack-developer": { provider: "fake-coding", model: "claude-opus-5-5" } },
});

let testDb: TestDatabase;
let storageRoot: string;
let workspaceRoot: string;
let app: FastifyInstance;
let checkpointer: Checkpointer;
let engine: WorkflowEngine;
let developer: DeveloperExecutionService;
let qa: QaService;
let provider: LocalDockerWorkspaceProvider;
let documents: DocumentStore;
let tasks: TaskService;

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-api-exec-"));
  workspaceRoot = await mkdtemp(path.join(tmpdir(), "atlas-api-ws-"));
  const agentIds = await registerAgents(testDb.db, registry);
  checkpointer = await createCheckpointer(testDb.connectionString);
  documents = new DocumentStore(testDb.db, new LocalFileStorage({ rootDir: storageRoot }));
  tasks = new TaskService(testDb.db, documents, registry);
  engine = new WorkflowEngine({
    db: testDb.db,
    documents,
    tasks,
    checkpointer: checkpointer.saver,
    provider: new FakeProvider([]),
    agentId: agentIds.get("project-manager") ?? "",
    config: {
      model: "m",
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
    runtime: new FakeCodingRuntime(sampleDeveloperScript),
    agentId: agentIds.get("full-stack-developer") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      runTimeoutMs: 60_000,
      projectBudgetUsd: 20,
    },
    logger: silent,
  });
  qa = new QaService({
    db: testDb.db,
    documents,
    storage: new LocalFileStorage({ rootDir: storageRoot }),
    tasks,
    registry,
    workspaces,
    developer,
    browser: new DockerBrowserRunner(),
    provider: createQaModelProvider("fake"),
    agentId: agentIds.get("qa-engineer") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "medium",
      maxOutputTokens: 8_000,
      projectBudgetUsd: 20,
      runTimeoutMs: 300_000,
      stepTimeoutMs: 3_000,
      caseTimeoutMs: 30_000,
      maxQaRuns: 2,
      maxFixAttempts: 1,
      scratchRoot: path.join(storageRoot, "tmp", "qa"),
    },
    logger: silent,
  });
  app = await buildApp({
    auth: { mode: "disabled", user: OWNER },
    projects: createProjectRepository(testDb.db),
    readinessChecks: {},
    workflows: { engine, queries: new WorkflowQueries(testDb.db, documents) },
    tasks: { service: tasks, registry, agentIds },
    execution: { workspaces, developer, qa },
  });
});

afterAll(async () => {
  await qa.shutdown();
  await developer.shutdown();
  await engine.shutdown();
  await app.close();
  await checkpointer.close();
  // Remove only this suite's containers (other suites may be running against the same daemon).
  for (const { id } of await testDb.db
    .select({ id: schema.workspaces.id })
    .from(schema.workspaces)) {
    await provider.destroy(id);
  }
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
  await rm(workspaceRoot, { recursive: true, force: true });
});

/** A project with an approved plan containing one developer task (as the workflow would create). */
async function projectWithDeveloperTask() {
  const project = await createProjectRepository(testDb.db).create(
    { name: "Hotel" },
    { actor: user, correlationId: "c" },
  );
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
          description: "Hero, rooms teaser, contact",
          suggestedRole: "full-stack-developer",
          milestoneId: "M1",
          dependsOn: [],
          acceptanceCriteria: ["Home page renders", "Layout is responsive"],
        },
      ],
    },
  });
  const stored = await documents.store(project.id, [requirements, plan]);
  await testDb.db.transaction(async (tx) => {
    await lockProject(tx, project.id);
    await documents.insert(tx, project.id, stored, null, user);
    const [run] = await tx
      .insert(schema.workflowRuns)
      .values({
        projectId: project.id,
        graphName: "test",
        threadId: randomUUID(),
        status: "completed",
      })
      .returning({ id: schema.workflowRuns.id });
    await tasks.createFromApprovedPlan(tx, {
      projectId: project.id,
      workflowRunId: run?.id ?? "",
      planDocumentId: plan.id,
      correlationId: "c",
    });
  });
  const [task] = await tasks.listTasks(project.id);
  return { projectId: project.id, taskId: task?.id ?? "" };
}

describe("workspaces and developer execution over HTTP", () => {
  it("provisions a workspace, executes a task, exposes the audited tool calls, and destroys the container", async () => {
    const { projectId, taskId } = await projectWithDeveloperTask();

    const created = await app.inject({ method: "POST", url: `/projects/${projectId}/workspaces` });
    expect(created.statusCode).toBe(201);
    const workspace = workspaceSchema.parse(created.json());
    expect(workspace).toMatchObject({
      projectId,
      status: "ready",
      networkPolicy: "none",
      provider: "local-docker",
    });
    // Idempotent: the project keeps one live workspace.
    expect(
      workspaceSchema.parse(
        (await app.inject({ method: "POST", url: `/projects/${projectId}/workspaces` })).json(),
      ).id,
    ).toBe(workspace.id);

    const detail = workspaceDetailSchema.parse(
      (await app.inject({ method: "GET", url: `/workspaces/${workspace.id}` })).json(),
    );
    expect(detail.runtime.state).toBe("running");

    const started = await app.inject({
      method: "POST",
      url: `/tasks/${taskId}/execute`,
      headers: { "x-correlation-id": "exec-1" },
    });
    expect(started.statusCode).toBe(202);
    const execution = taskExecutionSchema.parse(started.json());

    // A second execution of the same task is a conflict while it is in progress.
    const again = await app.inject({ method: "POST", url: `/tasks/${taskId}/execute` });
    expect(again.statusCode).toBe(409);
    expect(apiErrorSchema.parse(again.json()).error.code).toBe("conflict");

    await developer.idle();
    const run = agentRunSchema.parse(
      (await app.inject({ method: "GET", url: `/agent-runs/${execution.agentRunId}` })).json(),
    );
    expect(run).toMatchObject({
      status: "completed",
      outcome: "needs_review",
      taskId,
      correlationId: "exec-1",
    });
    expect(run.input).toMatchObject({
      kind: "developer_task",
      workspaceId: workspace.id,
      branch: "atlas/task-t1",
    });
    expect(run.outputDocumentIds).toHaveLength(1);

    const toolCalls = await app.inject({
      method: "GET",
      url: `/agent-runs/${execution.agentRunId}/tool-calls`,
    });
    const items = toolCalls.json<{ items: unknown[] }>().items.map((i) => toolCallSchema.parse(i));
    expect(items.map((c) => c.toolName)).toEqual([
      "workspace.list_files",
      "workspace.write_file",
      "workspace.execute_command",
      "workspace.git_status",
    ]);
    expect(items.every((c) => c.status === "succeeded")).toBe(true);

    const task = taskSchema.parse(
      (await app.inject({ method: "GET", url: `/tasks/${taskId}` })).json(),
    );
    expect(task.status).toBe("in_review");

    const destroyed = await app.inject({
      method: "POST",
      url: `/workspaces/${workspace.id}/destroy`,
    });
    expect(destroyed.statusCode).toBe(200);
    expect(workspaceSchema.parse(destroyed.json()).status).toBe("destroyed");
  });

  it(
    "verifies a task with QA, reports defects with evidence, and serves artifacts safely",
    { timeout: 300_000 },
    async () => {
      const { projectId, taskId } = await projectWithDeveloperTask();
      await app.inject({ method: "POST", url: `/tasks/${taskId}/execute` });
      await developer.idle();

      // The offline sample developer writes no index.html, so the home page check fails.
      const started = await app.inject({ method: "POST", url: `/tasks/${taskId}/qa`, payload: {} });
      expect(started.statusCode).toBe(202);
      const execution = qaExecutionSchema.parse(started.json());
      await qa.idle();
      const run = agentRunSchema.parse(
        (await app.inject({ method: "GET", url: `/agent-runs/${execution.agentRunId}` })).json(),
      );
      expect(run).toMatchObject({
        agentKey: "qa-engineer",
        status: "completed",
        outcome: "qa_failed",
      });
      expect(run.input).toMatchObject({ kind: "qa_verification", taskId });

      const defects = (await app.inject({ method: "GET", url: `/tasks/${taskId}/defects` }))
        .json<{ items: unknown[] }>()
        .items.map((d) => defectSchema.parse(d));
      expect(defects.length).toBeGreaterThan(0);
      expect(defects[0]?.actual).toMatch(/GET \/ returned 404/);
      const project = (
        await app.inject({ method: "GET", url: `/projects/${projectId}/defects?status=open` })
      ).json<{ items: unknown[] }>();
      expect(project.items).toHaveLength(defects.length);

      const artifacts = (await app.inject({ method: "GET", url: `/tasks/${taskId}/artifacts` }))
        .json<{ items: unknown[] }>()
        .items.map((a) => artifactSchema.parse(a));
      const png = artifacts.find((a) => a.contentType === "image/png");
      const trace = artifacts.find((a) => a.name.endsWith(".zip"));
      const image = await app.inject({ method: "GET", url: `/artifacts/${png!.id}/content` });
      expect(image.headers["content-type"]).toBe("image/png");
      expect(image.headers["x-content-type-options"]).toBe("nosniff");
      expect(image.rawPayload.subarray(1, 4).toString()).toBe("PNG");
      const zip = await app.inject({ method: "GET", url: `/artifacts/${trace!.id}/content` });
      expect(zip.headers["content-type"]).toBe("application/octet-stream");
      expect(zip.headers["content-disposition"]).toMatch(/^attachment; filename="TC1-trace\.zip"$/);

      // A task not in review cannot be verified; a defect task cannot be verified directly.
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/tasks/${defects[0]!.defectTaskId}/qa`,
            payload: {},
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (await app.inject({ method: "GET", url: `/tasks/${taskId}/qa-loops` })).json(),
      ).toEqual({ items: [] });
    },
  );

  it("maps missing resources and invalid ids to client errors", async () => {
    const missing = randomUUID();
    for (const [method, url, status] of [
      ["GET", `/workspaces/${missing}`, 404],
      ["POST", `/workspaces/${missing}/destroy`, 404],
      ["POST", `/projects/${missing}/workspaces`, 404],
      ["POST", `/tasks/${missing}/execute`, 404],
      ["POST", `/agent-runs/${missing}/cancel`, 404],
      ["GET", `/agent-runs/${missing}/tool-calls`, 404],
      ["GET", "/workspaces/not-a-uuid", 400],
      ["POST", `/tasks/${missing}/qa`, 404],
      ["GET", `/defects/${missing}`, 404],
      ["GET", `/qa-loops/${missing}`, 404],
      ["POST", `/qa-loops/${missing}/cancel`, 404],
      ["GET", `/artifacts/${missing}/content`, 404],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      apiErrorSchema.parse(res.json());
    }
  });
});
