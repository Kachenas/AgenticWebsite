import { mkdtemp, rm } from "node:fs/promises";
import { OWNER } from "../src/auth.js";
import { tmpdir } from "node:os";
import path from "node:path";

import { FakeProvider, type FakeReply } from "@atlas/agent-runtime";
import { createAgentRegistry, sampleClarificationOutput, samplePlanOutput } from "@atlas/agents";
import {
  agentRunSchema,
  agentSummarySchema,
  agentTaskInputSchema,
  apiErrorSchema,
  taskEventSchema,
  taskSchema,
  approvalSchema,
  documentMetadataSchema,
  workflowEventSchema,
  workflowRunSchema,
  type WorkflowRun,
} from "@atlas/contracts";
import { createProjectRepository } from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import {
  DocumentStore,
  TaskService,
  WorkflowEngine,
  createCheckpointer,
  registerAgents,
  type Checkpointer,
} from "@atlas/orchestrator";
import { LocalFileStorage } from "@atlas/storage";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { WorkflowQueries } from "../src/workflows/queries.js";

const BRIEF =
  "Build a responsive marketing website for a boutique hotel with room listings, an inquiry form, gallery, location information, and an admin-managed content area.";
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

let testDb: TestDatabase;
let storageRoot: string;
let agentId: string;
let agentIds: Map<string, string>;
const registry = createAgentRegistry({ provider: "fake", model: "claude-opus-5-5" });
let current:
  { app: FastifyInstance; engine: WorkflowEngine; checkpointer: Checkpointer } | undefined;

async function setup(replies: FakeReply[]) {
  const checkpointer = await createCheckpointer(testDb.connectionString);
  const documents = new DocumentStore(testDb.db, new LocalFileStorage({ rootDir: storageRoot }));
  const tasks = new TaskService(testDb.db, documents, registry);
  const engine = new WorkflowEngine({
    db: testDb.db,
    documents,
    tasks,
    checkpointer: checkpointer.saver,
    provider: new FakeProvider(replies),
    agentId,
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      maxOutputTokens: 32_000,
      runTimeoutMs: 60_000,
      projectBudgetUsd: 20,
    },
    logger: silent,
  });
  const app = await buildApp({
    auth: { mode: "disabled", user: OWNER },
    projects: createProjectRepository(testDb.db),
    readinessChecks: {},
    workflows: { engine, queries: new WorkflowQueries(testDb.db, documents) },
    tasks: { service: tasks, registry, agentIds },
  });
  current = { app, engine, checkpointer };
  return { app, engine };
}

async function getWorkflow(app: FastifyInstance, id: string): Promise<WorkflowRun> {
  const res = await app.inject({ method: "GET", url: `/workflows/${id}` });
  expect(res.statusCode).toBe(200);
  return workflowRunSchema.parse(res.json());
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-api-wf-"));
  agentIds = await registerAgents(testDb.db, registry);
  agentId = agentIds.get("project-manager") ?? "";
});

afterEach(async () => {
  if (current) {
    await current.engine.shutdown();
    await current.app.close();
    await current.checkpointer.close();
    current = undefined;
  }
});

afterAll(async () => {
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
});

describe("planning workflow over HTTP", () => {
  it("brief → clarification → plan → approval → completed", async () => {
    const { app, engine } = await setup([
      { output: sampleClarificationOutput() },
      { output: samplePlanOutput() },
    ]);
    const project = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "Hotel" },
    });
    const projectId = project.json<{ id: string }>().id;

    const started = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/workflows`,
      headers: { "x-correlation-id": "http-flow" },
      payload: { brief: BRIEF },
    });
    expect(started.statusCode).toBe(202);
    const wf = workflowRunSchema.parse(started.json());
    expect(started.headers.location).toBe(`/workflows/${wf.id}`);
    expect(wf.correlationId).toBe("http-flow");
    await engine.waitForIdle();

    const waiting = await getWorkflow(app, wf.id);
    expect(waiting.pendingAction?.type).toBe("clarification");

    const answered = await app.inject({
      method: "POST",
      url: `/workflows/${wf.id}/clarifications`,
      payload: { answers: [{ questionId: "Q1", answer: "Inquiries only" }] },
    });
    expect(answered.statusCode).toBe(202);
    await engine.waitForIdle();

    // Approval inbox shows the pending plan approval.
    const inbox = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/approvals?status=pending`,
    });
    const pending = inbox.json<{ items: unknown[] }>().items.map((a) => approvalSchema.parse(a));
    expect(pending).toHaveLength(1);
    const approval = pending[0]!;
    expect(approval).toMatchObject({
      actionType: "plan_approval",
      workflowRunId: wf.id,
      requestedBy: { type: "agent", id: "project-manager" },
    });

    // A revision request without a comment is rejected before reaching the engine.
    const noComment = await app.inject({
      method: "POST",
      url: `/approvals/${approval.id}/decision`,
      payload: { decision: "request_revision" },
    });
    expect(noComment.statusCode).toBe(400);

    const approved = await app.inject({
      method: "POST",
      url: `/approvals/${approval.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(approved.statusCode).toBe(202);

    // Duplicate decision: 409, no second resume.
    const duplicate = await app.inject({
      method: "POST",
      url: `/approvals/${approval.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(apiErrorSchema.parse(duplicate.json()).error.code).toBe("conflict");
    await engine.waitForIdle();

    expect(await getWorkflow(app, wf.id)).toMatchObject({
      status: "completed",
      outcome: "approved",
    });
    const projectAfter = await app.inject({ method: "GET", url: `/projects/${projectId}` });
    expect(projectAfter.json<{ status: string }>().status).toBe("active");

    // Timeline, runs, and documents are queryable.
    const events = (await app.inject({ method: "GET", url: `/workflows/${wf.id}/events` }))
      .json<{ items: unknown[] }>()
      .items.map((e) => workflowEventSchema.parse(e));
    expect(events[0]?.eventType).toBe("workflow.started");
    expect(events.at(-1)?.eventType).toBe("workflow.completed");
    expect(events.find((e) => e.eventType === "approval.approved")?.actor).toEqual({
      type: "user",
      id: "owner",
    });

    const runs = (await app.inject({ method: "GET", url: `/projects/${projectId}/agent-runs` }))
      .json<{ items: unknown[] }>()
      .items.map((r) => agentRunSchema.parse(r));
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.status === "completed")).toBe(true);

    const docs = (await app.inject({ method: "GET", url: `/projects/${projectId}/documents` }))
      .json<{ items: unknown[] }>()
      .items.map((d) => documentMetadataSchema.parse(d));
    expect(docs.map((d) => d.type).sort()).toEqual([
      "brief",
      "clarification_request",
      "clarification_response",
      "project_plan",
      "requirements",
    ]);

    const workflows = await app.inject({ method: "GET", url: `/projects/${projectId}/workflows` });
    expect(workflows.json<{ items: unknown[] }>().items).toHaveLength(1);
    // ---- Phase 4: approved plan → tasks with owners, criteria, and dependencies
    const taskList = (await app.inject({ method: "GET", url: `/projects/${projectId}/tasks` }))
      .json<{ items: unknown[] }>()
      .items.map((t) => taskSchema.parse(t));
    expect(taskList.map((t) => [t.planKey, t.status, t.owner?.agentKey])).toEqual([
      ["T1", "ready", "ui-ux-designer"],
      ["T2", "pending", "full-stack-developer"],
      ["T3", "pending", "qa-engineer"],
    ]);
    const [t1, t2, t3] = taskList;

    // Handoff preview is a valid AGENTS.md envelope scoped to the task.
    const handoff = agentTaskInputSchema.parse(
      (await app.inject({ method: "GET", url: `/tasks/${t1!.id}/handoff` })).json(),
    );
    expect(handoff).toMatchObject({
      agentKey: "ui-ux-designer",
      outputSchemaId: "design-output.v1",
    });
    expect(handoff.contextRefs.map((r) => r.purpose)).toEqual([
      "approved requirements",
      "approved project plan",
    ]);

    // Transitions: starting needs completed dependencies; completing needs evidence.
    const transition = (id: string, payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/tasks/${id}/transition`, payload });
    expect((await transition(t2!.id, { to: "in_progress" })).statusCode).toBe(409);
    expect((await transition(t1!.id, { to: "in_progress" })).statusCode).toBe(200);
    expect((await transition(t1!.id, { to: "completed" })).statusCode).toBe(400);
    const completed = await transition(t1!.id, {
      to: "completed",
      evidence: {
        acceptanceResults: t1!.acceptanceCriteria.map((criterion) => ({
          criterion,
          result: "pass",
          evidence: "reviewed sitemap and layouts",
        })),
      },
    });
    expect(completed.statusCode).toBe(200);
    const t2After = taskSchema.parse(
      (await app.inject({ method: "GET", url: `/tasks/${t2!.id}` })).json(),
    );
    expect(t2After.status).toBe("ready");

    // Cyclic dependency rejected with 400 and a readable path.
    const cyclic = await app.inject({
      method: "POST",
      url: `/tasks/${t2!.id}/dependencies`,
      payload: { dependsOnTaskId: t3!.id },
    });
    expect(cyclic.statusCode).toBe(400);
    expect(apiErrorSchema.parse(cyclic.json()).error.message).toMatch(/cycle: T2 → T3 → T2/);

    // Task history and the agent registry are visible.
    const taskEvents = (await app.inject({ method: "GET", url: `/tasks/${t1!.id}/events` }))
      .json<{ items: unknown[] }>()
      .items.map((e) => taskEventSchema.parse(e));
    expect(taskEvents.map((e) => e.eventType)).toEqual([
      "task.created",
      "task.status_changed",
      "task.status_changed",
    ]);
    const agents = (await app.inject({ method: "GET", url: "/agents" }))
      .json<{ items: unknown[] }>()
      .items.map((a) => agentSummarySchema.parse(a));
    expect(agents).toHaveLength(7);
    expect(agents.every((a) => a.id !== null)).toBe(true);
    expect(JSON.stringify(agents)).not.toContain("systemInstructions");
  });

  it("maps engine errors to HTTP statuses", async () => {
    const { app, engine } = await setup([{ output: samplePlanOutput() }]);
    const projectId = (
      await app.inject({ method: "POST", url: "/projects", payload: { name: "X" } })
    ).json<{ id: string }>().id;
    const start = () =>
      app.inject({
        method: "POST",
        url: `/projects/${projectId}/workflows`,
        payload: { brief: BRIEF },
      });

    const first = workflowRunSchema.parse((await start()).json());
    expect((await start()).statusCode).toBe(409); // one active workflow per project
    await engine.waitForIdle();

    // Not waiting for clarification → 409; cannot pause a waiting workflow → 409.
    const wrongAction = await app.inject({
      method: "POST",
      url: `/workflows/${first.id}/clarifications`,
      payload: { answers: [{ questionId: "Q1", answer: "x" }] },
    });
    expect(wrongAction.statusCode).toBe(409);
    expect(
      (await app.inject({ method: "POST", url: `/workflows/${first.id}/pause` })).statusCode,
    ).toBe(409);

    // Unknown ids → 404; malformed ids → 400.
    const unknown = "7d0f0c2e-1111-4a2b-9c3d-000000000000";
    expect((await app.inject({ method: "GET", url: `/workflows/${unknown}` })).statusCode).toBe(
      404,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/approvals/${unknown}/decision`,
          payload: { decision: "approve" },
        })
      ).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: "GET", url: "/workflows/not-a-uuid" })).statusCode).toBe(
      400,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/projects/${unknown}/workflows`,
          payload: { brief: BRIEF },
        })
      ).statusCode,
    ).toBe(404);

    // Cancel works once, then 409.
    expect(
      (await app.inject({ method: "POST", url: `/workflows/${first.id}/cancel` })).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "POST", url: `/workflows/${first.id}/cancel` })).statusCode,
    ).toBe(409);
  });
});
