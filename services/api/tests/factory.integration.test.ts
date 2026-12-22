import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { FakeProvider } from "@atlas/agent-runtime";
import { createAgentRegistry, sampleClarificationOutput, samplePlanOutput } from "@atlas/agents";
import {
  apiErrorSchema,
  approvalSchema,
  deliveryDetailSchema,
  deliverySchema,
  projectTemplateSchema,
  scaffoldRecordSchema,
  templateSummarySchema,
} from "@atlas/contracts";
import { createProjectRepository, listAuditForTarget, schema } from "@atlas/database";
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
  WebsiteFactory,
  WorkflowEngine,
  WorkspaceService,
  createCheckpointer,
  registerAgents,
  type Checkpointer,
} from "@atlas/orchestrator";
import { LocalFileStorage } from "@atlas/storage";
import { LOCAL_WORKSPACE_ENVIRONMENT, TemplateCatalog } from "@atlas/templates";
import { LocalDockerWorkspaceProvider } from "@atlas/workspace";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { OWNER } from "../src/auth.js";
import { WorkflowQueries } from "../src/workflows/queries.js";

/**
 * Phase 10 over HTTP (ADR-015): the Project Manager selects a template with the plan, approval
 * records it, the project is scaffolded in a real Docker workspace, and a delivery package is
 * built and downloaded. Fake model provider; no model calls.
 */

const BRIEF =
  "Build a responsive marketing website for a boutique hotel with room listings, an inquiry form, gallery, location information, and an admin-managed content area.";
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const registry = createAgentRegistry({ provider: "fake", model: "claude-opus-5-5" });

let testDb: TestDatabase;
let scratch: string;
let app: FastifyInstance;
let engine: WorkflowEngine;
let factory: WebsiteFactory;
let checkpointer: Checkpointer;
let provider: LocalDockerWorkspaceProvider;
let fakeProvider: FakeProvider;

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  scratch = await mkdtemp(path.join(tmpdir(), "atlas-api-factory-"));
  const agentIds = await registerAgents(testDb.db, registry);
  checkpointer = await createCheckpointer(testDb.connectionString);
  const storage = new LocalFileStorage({ rootDir: path.join(scratch, "storage") });
  const documents = new DocumentStore(testDb.db, storage);
  const tasks = new TaskService(testDb.db, documents, registry);
  const templates = {
    catalog: await TemplateCatalog.load(),
    environment: LOCAL_WORKSPACE_ENVIRONMENT,
  };
  fakeProvider = new FakeProvider([
    { output: sampleClarificationOutput() },
    // An unoffered template is repaired before the plan reaches the reviewer.
    {
      output: { ...samplePlanOutput(), template: { templateId: "vue-laravel", rationale: "PHP" } },
    },
    { output: samplePlanOutput() },
  ]);
  engine = new WorkflowEngine({
    db: testDb.db,
    documents,
    tasks,
    checkpointer: checkpointer.saver,
    provider: fakeProvider,
    agentId: agentIds.get("project-manager") ?? "",
    templates,
    config: {
      model: "m",
      effort: "high",
      maxOutputTokens: 32_000,
      runTimeoutMs: 60_000,
      projectBudgetUsd: 20,
    },
    logger: silent,
  });
  provider = new LocalDockerWorkspaceProvider({
    workspaceRoot: await mkdtemp(path.join(scratch, "ws-")),
  });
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
        maxCommandSeconds: 60,
        maxOutputBytes: 64 * 1024,
      },
    },
    silent,
  );
  factory = new WebsiteFactory({
    db: testDb.db,
    documents,
    storage,
    workspaces,
    templates,
    logger: silent,
  });
  // Execution routes need a developer; it is never started in this test.
  const developer = new DeveloperExecutionService({
    db: testDb.db,
    documents,
    tasks,
    registry,
    workspaces,
    runtime: { name: "unused" } as never,
    agentId: agentIds.get("full-stack-developer") ?? "",
    config: { model: "m", effort: "high", runTimeoutMs: 60_000, projectBudgetUsd: 20 },
    logger: silent,
    factory,
  });
  const qa = new QaService({
    db: testDb.db,
    documents,
    storage,
    tasks,
    registry,
    workspaces,
    developer,
    browser: { run: () => Promise.reject(new Error("unused")) },
    provider: fakeProvider,
    agentId: agentIds.get("qa-engineer") ?? "",
    config: {
      model: "m",
      effort: "medium",
      maxOutputTokens: 8_000,
      projectBudgetUsd: 20,
      runTimeoutMs: 60_000,
      stepTimeoutMs: 5_000,
      caseTimeoutMs: 10_000,
      maxQaRuns: 2,
      maxFixAttempts: 1,
      scratchRoot: path.join(scratch, "qa"),
    },
    logger: silent,
    factory,
  });
  app = await buildApp({
    auth: { mode: "disabled", user: OWNER },
    projects: createProjectRepository(testDb.db),
    readinessChecks: {},
    workflows: { engine, queries: new WorkflowQueries(testDb.db, documents) },
    tasks: { service: tasks, registry, agentIds },
    execution: { workspaces, developer, qa },
    factory,
  });
});

afterAll(async () => {
  await factory.shutdown();
  await engine.shutdown();
  await app.close();
  await checkpointer.close();
  // Only this suite's containers: other suites may be running in parallel.
  for (const id of await provider.listManaged().catch(() => [])) {
    const [row] = await testDb.db
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, id));
    if (row) await provider.destroy(id);
  }
  await testDb.destroy();
  await rm(scratch, { recursive: true, force: true });
});

async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe("website factory over HTTP", () => {
  it("lists the catalog with availability", async () => {
    const res = await app.inject({ method: "GET", url: "/templates" });
    expect(res.statusCode).toBe(200);
    const items = res.json<{ items: unknown[] }>().items.map((t) => templateSummarySchema.parse(t));
    expect(items.map((t) => [t.id, t.selectable])).toEqual([
      ["vue-laravel", false],
      ["vue-marketing", true],
      ["vue-node", true],
    ]);
    expect((await app.inject({ method: "GET", url: "/templates/vue-node" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/templates/nope" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/templates/BAD!" })).statusCode).toBe(400);
  });

  it("plan approval selects the template; scaffold and delivery follow", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "Hotel Luna" },
    });
    const projectId = created.json<{ id: string }>().id;

    // Without an approved plan there is no template to scaffold.
    const early = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/scaffold`,
      payload: {},
    });
    expect(early.statusCode).toBe(409);
    expect(apiErrorSchema.parse(early.json()).error.message).toMatch(/no selected template/);

    const wf = (
      await app.inject({
        method: "POST",
        url: `/projects/${projectId}/workflows`,
        payload: { brief: BRIEF },
      })
    ).json<{ id: string }>();
    await engine.waitForIdle();
    await app.inject({
      method: "POST",
      url: `/workflows/${wf.id}/clarifications`,
      payload: { answers: [{ questionId: "Q1", answer: "Inquiries only" }] },
    });
    await engine.waitForIdle();
    // The PM was offered only the selectable templates and needed one repair.
    expect(fakeProvider.requests.at(1)?.messages[0]).toMatchObject({
      text: expect.stringContaining('"id": "vue-marketing"') as unknown,
    });
    expect(JSON.stringify(fakeProvider.requests.at(1)?.messages)).not.toContain(
      '"id": "vue-laravel"',
    );
    expect(fakeProvider.requests).toHaveLength(3);

    const approval = approvalSchema.parse(
      (
        await app.inject({ method: "GET", url: `/projects/${projectId}/approvals?status=pending` })
      ).json<{ items: unknown[] }>().items[0],
    );
    await app.inject({
      method: "POST",
      url: `/approvals/${approval.id}/decision`,
      payload: { decision: "approve" },
    });
    await engine.waitForIdle();

    const selected = projectTemplateSchema.parse(
      (await app.inject({ method: "GET", url: `/projects/${projectId}/template` })).json(),
    );
    expect(selected.selection).toMatchObject({ templateId: "vue-node", templateVersion: "1.0.0" });
    expect(selected.selection?.rationale).toMatch(/inquiry form/);
    expect(selected.scaffold).toBeNull();
    const audit = await listAuditForTarget(testDb.db, {
      targetType: "project",
      targetId: projectId,
    });
    expect(audit.map((a) => a.action)).toContain("template.selected");

    const scaffolded = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/scaffold`,
      payload: { runChecks: true },
    });
    expect(scaffolded.statusCode).toBe(201);
    const scaffold = scaffoldRecordSchema.parse(scaffolded.json());
    expect(scaffold.checks?.every((c) => c.status === "passed")).toBe(true);

    const started = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/deliveries`,
      payload: {},
    });
    expect(started.statusCode).toBe(202);
    const delivery = deliverySchema.parse(started.json());
    const ready = await waitFor(async () => {
      const res = await app.inject({ method: "GET", url: `/deliveries/${delivery.id}` });
      const detail = deliveryDetailSchema.parse(res.json());
      return detail.status === "building" ? null : detail;
    });
    expect(ready).toMatchObject({ status: "ready", checksPassed: true, branch: "main" });
    expect(ready.report?.template?.id).toBe("vue-node");

    const list = await app.inject({ method: "GET", url: `/projects/${projectId}/deliveries` });
    expect(list.json<{ items: unknown[] }>().items).toHaveLength(1);

    const content = await app.inject({
      method: "GET",
      url: `/artifacts/${ready.packageArtifactId ?? ""}/content`,
    });
    expect(content.statusCode).toBe(200);
    expect(content.headers["content-disposition"]).toMatch(
      /^attachment; filename="delivery-hotel-luna-[0-9a-f]{7}\.tar\.gz"$/,
    );
    expect(gunzipSync(content.rawPayload).subarray(257, 262).toString()).toBe("ustar");

    // Unknown tasks and projects are 404s.
    const unknown = "00000000-0000-4000-8000-000000000000";
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/projects/${projectId}/deliveries`,
          payload: { taskId: unknown },
        })
      ).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: "GET", url: `/deliveries/${unknown}` })).statusCode).toBe(
      404,
    );
    expect(
      (await app.inject({ method: "GET", url: `/projects/${unknown}/template` })).statusCode,
    ).toBe(404);
  });
});
