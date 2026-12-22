import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FakeProvider, ProviderError, type FakeReply } from "@atlas/agent-runtime";
import { createAgentRegistry, sampleClarificationOutput, samplePlanOutput } from "@atlas/agents";
import type { WorkflowRun } from "@atlas/contracts";
import {
  createProjectRepository,
  getWorkflowRun,
  listApprovals,
  listWorkflowEvents,
  schema,
} from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import { LocalFileStorage } from "@atlas/storage";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createCheckpointer, type Checkpointer } from "../src/checkpointer.js";
import { DocumentStore } from "../src/documents.js";
import { toWorkflowDto } from "../src/dto.js";
import { registerAgents } from "../src/agents.js";
import { WorkflowCommandError, WorkflowEngine } from "../src/engine.js";
import { TaskService } from "../src/tasks/service.js";

const BRIEF =
  "Build a responsive marketing website for a boutique hotel with room listings, an inquiry form, gallery, location information, and an admin-managed content area.";
const user = { type: "user", id: "local-user" } as const;
const ctx = { actor: user, correlationId: "it-workflow" };
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const registry = createAgentRegistry({ provider: "fake", model: "claude-opus-5-5" });
const taskService = () =>
  new TaskService(
    testDb.db,
    new DocumentStore(testDb.db, new LocalFileStorage({ rootDir: storageRoot })),
    registry,
  );

let testDb: TestDatabase;
let storageRoot: string;
let agentId: string;
const open: { engine: WorkflowEngine; checkpointer: Checkpointer }[] = [];

async function newEngine(
  replies: FakeReply[],
  options: { delayMs?: number; budget?: number; fallback?: FakeReply } = {},
) {
  const checkpointer = await createCheckpointer(testDb.connectionString);
  const provider = new FakeProvider(replies, {
    delayMs: options.delayMs ?? 0,
    ...(options.fallback ? { fallback: options.fallback } : {}),
  });
  const documents = new DocumentStore(testDb.db, new LocalFileStorage({ rootDir: storageRoot }));
  const engine = new WorkflowEngine({
    db: testDb.db,
    documents,
    tasks: new TaskService(testDb.db, documents, registry),
    provider,
    agentId,
    checkpointer: checkpointer.saver,
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      maxOutputTokens: 32_000,
      runTimeoutMs: 60_000,
      projectBudgetUsd: options.budget ?? 20,
    },
    logger: silent,
  });
  open.push({ engine, checkpointer });
  return { engine, provider, checkpointer };
}

async function stop(entry: { engine: WorkflowEngine; checkpointer: Checkpointer }) {
  await entry.engine.shutdown();
  await entry.checkpointer.close();
  open.splice(open.indexOf(entry), 1);
}

async function newProject(): Promise<string> {
  const project = await createProjectRepository(testDb.db).create(
    { name: "Hotel" },
    { actor: user, correlationId: "c" },
  );
  return project.id;
}

async function current(id: string): Promise<WorkflowRun> {
  const row = await getWorkflowRun(testDb.db, id);
  if (!row) throw new Error("workflow missing");
  return toWorkflowDto(row);
}

async function runsFor(workflowRunId: string) {
  return testDb.db
    .select()
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.workflowRunId, workflowRunId))
    .orderBy(asc(schema.agentRuns.createdAt));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-orchestrator-"));
  agentId = (await registerAgents(testDb.db, registry)).get("project-manager") ?? "";
});

afterEach(async () => {
  for (const entry of [...open]) await stop(entry);
});

afterAll(async () => {
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
});

describe("project-planning workflow", () => {
  it("pauses for clarification and approval, then completes as approved", async () => {
    const { engine, provider } = await newEngine([
      { output: sampleClarificationOutput() },
      { output: samplePlanOutput() },
    ]);
    const projectId = await newProject();

    const started = await engine.start(projectId, BRIEF, ctx);
    expect(started).toMatchObject({
      status: "running",
      currentPhase: "intake",
      graphName: "project-planning",
    });
    await engine.waitForIdle();

    let wf = await current(started.id);
    expect(wf).toMatchObject({ status: "waiting", currentPhase: "clarification" });
    expect(wf.pendingAction?.type).toBe("clarification");

    await engine.submitClarifications(
      started.id,
      { answers: [{ questionId: "Q1", answer: "Inquiries only" }] },
      ctx,
    );
    await engine.waitForIdle();

    wf = await current(started.id);
    expect(wf).toMatchObject({ status: "waiting", currentPhase: "approval" });
    expect(wf.pendingAction?.type).toBe("approval");
    expect(wf.summary).toMatchObject({ clarificationRounds: 1, revisions: 0 });
    expect(wf.summary.planDocumentId).toBeTruthy();
    const approvalId = wf.pendingAction?.type === "approval" ? wf.pendingAction.approvalId : "";

    // The second analysis saw the answers.
    const second = provider.requests[1]!.messages[0]!;
    expect(second.role === "user" && second.text).toContain("<answer>Inquiries only</answer>");

    await engine.decide(approvalId, "approve", null, ctx);
    await engine.waitForIdle();

    wf = await current(started.id);
    expect(wf).toMatchObject({
      status: "completed",
      outcome: "approved",
      currentPhase: "completed",
      pendingAction: null,
    });
    expect(wf.endedAt).not.toBeNull();

    const [project] = await testDb.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));
    expect(project?.status).toBe("active");

    const approvals = await listApprovals(testDb.db, projectId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ status: "approved", reviewedById: "local-user" });

    const events = (await listWorkflowEvents(testDb.db, started.id)).map((e) => e.eventType);
    expect(events).toEqual([
      "workflow.started",
      "workflow.phase_changed",
      "workflow.phase_changed",
      "workflow.waiting",
      "clarification.answered",
      "workflow.phase_changed", // clarification → planning
      "workflow.phase_changed", // planning → approval (plan produced)
      "approval.requested",
      "workflow.waiting",
      "approval.approved",
      "tasks.created",
      "workflow.phase_changed",
      "workflow.completed",
    ]);
    expect((await runsFor(started.id)).map((r) => r.workflowStep)).toEqual([
      "analyze:1",
      "analyze:2",
    ]);

    // Phase 4: the approved plan became tasks with owners, criteria, and dependencies.
    const created = await taskService().listTasks(projectId);
    expect(created.map((t) => [t.planKey, t.status, t.owner?.agentKey])).toEqual([
      ["T1", "ready", "ui-ux-designer"],
      ["T2", "pending", "full-stack-developer"],
      ["T3", "pending", "qa-engineer"],
    ]);
    const byKey = new Map(created.map((t) => [t.planKey, t]));
    expect(byKey.get("T2")?.dependsOn).toEqual([byKey.get("T1")?.id]);
    expect(byKey.get("T3")?.dependsOn).toEqual([byKey.get("T2")?.id]);
    expect(created.every((t) => t.acceptanceCriteria.length > 0 && t.owner !== null)).toBe(true);
    expect(created.every((t) => t.sourceDocumentId === wf.summary.planDocumentId)).toBe(true);
  });

  it("routes a revision request back to analysis with the feedback, then approves", async () => {
    const { engine, provider } = await newEngine([
      { output: samplePlanOutput() },
      { output: samplePlanOutput() },
    ]);
    const projectId = await newProject();
    const { id } = await engine.start(projectId, BRIEF, ctx);
    await engine.waitForIdle();

    const first = await current(id);
    const firstApproval =
      first.pendingAction?.type === "approval" ? first.pendingAction.approvalId : "";
    await engine.decide(
      firstApproval,
      "request_revision",
      "Add a blog section for local events.",
      ctx,
    );
    await engine.waitForIdle();

    const revised = await current(id);
    expect(revised).toMatchObject({ status: "waiting", currentPhase: "approval" });
    expect(revised.summary.revisions).toBe(1);
    const secondApproval =
      revised.pendingAction?.type === "approval" ? revised.pendingAction.approvalId : "";
    expect(secondApproval).not.toBe(firstApproval);

    const revisionPrompt = provider.requests[1]!.messages[0]!;
    expect(revisionPrompt.role === "user" && revisionPrompt.text).toContain(
      "<revision_request>\nAdd a blog section for local events.\n</revision_request>",
    );

    await engine.decide(secondApproval, "approve", null, ctx);
    await engine.waitForIdle();
    expect((await current(id)).outcome).toBe("approved");
    expect((await listApprovals(testDb.db, projectId)).map((a) => a.status).sort()).toEqual([
      "approved",
      "revision_requested",
    ]);
  });

  it("ends as rejected and leaves the project in draft", async () => {
    const { engine } = await newEngine([{ output: samplePlanOutput() }]);
    const projectId = await newProject();
    const { id } = await engine.start(projectId, BRIEF, ctx);
    await engine.waitForIdle();
    const wf = await current(id);
    await engine.decide(
      wf.pendingAction?.type === "approval" ? wf.pendingAction.approvalId : "",
      "reject",
      "Not now",
      ctx,
    );
    await engine.waitForIdle();

    expect(await current(id)).toMatchObject({ status: "completed", outcome: "rejected" });
    const [project] = await testDb.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));
    expect(project?.status).toBe("draft");
  });
});

describe("duplicate and conflicting commands", () => {
  it("applies only one of two concurrent decisions", async () => {
    const { engine, provider } = await newEngine([
      { output: samplePlanOutput() },
      { output: samplePlanOutput() },
    ]);
    const { id } = await engine.start(await newProject(), BRIEF, ctx);
    await engine.waitForIdle();
    const wf = await current(id);
    const approvalId = wf.pendingAction?.type === "approval" ? wf.pendingAction.approvalId : "";

    const results = await Promise.allSettled([
      engine.decide(approvalId, "approve", null, ctx),
      engine.decide(approvalId, "request_revision", "change it", ctx),
    ]);
    await engine.waitForIdle();

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const reasons = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(WorkflowCommandError);
    expect(reasons[0]).toMatchObject({ code: "conflict" });

    const final = await current(id);
    // Whichever decision won, the workflow did not run twice.
    expect(["completed", "waiting"]).toContain(final.status);
    expect(provider.requests.length).toBeLessThanOrEqual(2);
    await expect(engine.decide(approvalId, "approve", null, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("rejects a second clarification submission and a second active workflow", async () => {
    const { engine } = await newEngine([{ output: sampleClarificationOutput() }], {
      fallback: { output: samplePlanOutput() },
    });
    const projectId = await newProject();
    const { id } = await engine.start(projectId, BRIEF, ctx);
    await expect(engine.start(projectId, BRIEF, ctx)).rejects.toMatchObject({ code: "conflict" });
    await engine.waitForIdle();

    const answers = { answers: [{ questionId: "Q1", answer: "x" }] };
    await engine.submitClarifications(id, answers, ctx);
    await expect(engine.submitClarifications(id, answers, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      engine.submitClarifications(id, { answers: [{ questionId: "Q42", answer: "x" }] }, ctx),
    ).rejects.toMatchObject({ code: "conflict" });
    await engine.waitForIdle();
  });

  it("validates answer question ids", async () => {
    const { engine } = await newEngine([{ output: sampleClarificationOutput() }]);
    const { id } = await engine.start(await newProject(), BRIEF, ctx);
    await engine.waitForIdle();
    await expect(
      engine.submitClarifications(id, { answers: [{ questionId: "Q42", answer: "x" }] }, ctx),
    ).rejects.toMatchObject({ code: "validation_error" });
  });
});

describe("durability", () => {
  it("survives a process restart during the approval pause", async () => {
    const first = await newEngine([{ output: samplePlanOutput() }]);
    const projectId = await newProject();
    const { id } = await first.engine.start(projectId, BRIEF, ctx);
    await first.engine.waitForIdle();
    const waiting = await current(id);
    expect(waiting.pendingAction?.type).toBe("approval");
    await stop(first);

    // New process: new checkpointer connection, new engine, nothing in memory.
    const second = await newEngine([]);
    expect(await second.engine.recover()).toEqual([]);
    const approvalId =
      waiting.pendingAction?.type === "approval" ? waiting.pendingAction.approvalId : "";
    await second.engine.decide(approvalId, "approve", null, ctx);
    await second.engine.waitForIdle();

    expect(await current(id)).toMatchObject({ status: "completed", outcome: "approved" });
    expect(second.provider.requests).toHaveLength(0);
    expect(await runsFor(id)).toHaveLength(1);
  });

  it("recovers a workflow interrupted mid-analysis and retries the step once", async () => {
    const slow = await newEngine([{ output: samplePlanOutput() }], { delayMs: 5_000 });
    const { id } = await slow.engine.start(await newProject(), BRIEF, ctx);
    await waitFor(async () => (await runsFor(id)).some((r) => r.status === "thinking"));
    await stop(slow);

    expect((await current(id)).status).toBe("running");
    const [interrupted] = await runsFor(id);
    expect(interrupted).toMatchObject({ status: "failed", workflowStep: "analyze:1", attempt: 1 });
    expect(interrupted?.error).toMatchObject({ failureClass: "interrupted" });

    const fresh = await newEngine([{ output: samplePlanOutput() }]);
    expect(await fresh.engine.recover()).toEqual([id]);
    await fresh.engine.waitForIdle();

    expect(await current(id)).toMatchObject({ status: "waiting", currentPhase: "approval" });
    expect((await runsFor(id)).map((r) => [r.workflowStep, r.attempt, r.status])).toEqual([
      ["analyze:1", 1, "failed"],
      ["analyze:1", 2, "completed"],
    ]);
    const events = (await listWorkflowEvents(testDb.db, id)).map((e) => e.eventType);
    expect(events).toContain("workflow.recovered");
  });
});

describe("pause, resume, cancel, retry", () => {
  it("pauses at the next step boundary and resumes", async () => {
    const { engine } = await newEngine([{ output: samplePlanOutput() }], { delayMs: 400 });
    const { id } = await engine.start(await newProject(), BRIEF, ctx);
    await waitFor(async () => (await runsFor(id)).length > 0);
    await engine.pause(id, ctx);
    expect((await current(id)).pauseRequested).toBe(true);
    await engine.waitForIdle();

    // The in-flight analysis finished; the next step honoured the pause.
    const paused = await current(id);
    expect(paused).toMatchObject({
      status: "paused",
      pendingAction: { type: "paused" },
      pauseRequested: false,
    });
    expect((await runsFor(id))[0]?.status).toBe("completed");

    await engine.resume(id, ctx);
    await engine.waitForIdle();
    expect(await current(id)).toMatchObject({
      status: "waiting",
      pendingAction: { type: "approval" },
    });
    await expect(engine.resume(id, ctx)).rejects.toMatchObject({ code: "conflict" });
  });

  it("cancels during analysis and stops the agent run", async () => {
    const { engine } = await newEngine([{ output: samplePlanOutput() }], { delayMs: 5_000 });
    const { id } = await engine.start(await newProject(), BRIEF, ctx);
    await waitFor(async () => (await runsFor(id)).some((r) => r.status === "thinking"));

    await engine.cancel(id, ctx);
    await engine.waitForIdle();

    expect(await current(id)).toMatchObject({ status: "cancelled" });
    expect((await runsFor(id))[0]?.status).toBe("cancelled");
    await expect(engine.cancel(id, ctx)).rejects.toMatchObject({ code: "conflict" });
  });

  it("cancels while awaiting approval and closes the approval", async () => {
    const { engine } = await newEngine([{ output: samplePlanOutput() }]);
    const projectId = await newProject();
    const { id } = await engine.start(projectId, BRIEF, ctx);
    await engine.waitForIdle();
    const wf = await current(id);
    const approvalId = wf.pendingAction?.type === "approval" ? wf.pendingAction.approvalId : "";

    await engine.cancel(id, ctx);
    expect((await listApprovals(testDb.db, projectId))[0]?.status).toBe("cancelled");
    await expect(engine.decide(approvalId, "approve", null, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
    // A new workflow can start once the old one is cancelled.
    await expect(engine.start(projectId, BRIEF, ctx)).resolves.toMatchObject({ status: "running" });
    await engine.waitForIdle();
  });

  it("waits for a human retry after a provider failure", async () => {
    const { engine } = await newEngine([
      {
        error: new ProviderError(
          "rate_limited",
          "provider_error",
          true,
          "Model provider rate limit reached",
        ),
      },
      { output: samplePlanOutput() },
    ]);
    const { id } = await engine.start(await newProject(), BRIEF, ctx);
    await engine.waitForIdle();

    const blocked = await current(id);
    expect(blocked).toMatchObject({ status: "waiting", currentPhase: "blocked" });
    expect(blocked.pendingAction).toMatchObject({ type: "retry", error: { code: "rate_limited" } });

    await engine.retry(id, ctx);
    await engine.waitForIdle();
    expect(await current(id)).toMatchObject({
      status: "waiting",
      pendingAction: { type: "approval" },
    });
    expect((await runsFor(id)).map((r) => r.workflowStep)).toEqual(["analyze:1", "analyze:2"]);
  });

  it("stops for a retry when the project budget is spent", async () => {
    const { engine } = await newEngine([{ output: sampleClarificationOutput() }], { budget: 0.01 });
    const projectId = await newProject();
    const { id } = await engine.start(projectId, BRIEF, ctx);
    await engine.waitForIdle();
    await engine.submitClarifications(id, { answers: [{ questionId: "Q1", answer: "x" }] }, ctx);
    await engine.waitForIdle();

    expect((await current(id)).pendingAction).toMatchObject({
      type: "retry",
      error: { failureClass: "budget_exceeded" },
    });
    await expect(engine.start(await newProject(), BRIEF, ctx)).resolves.toBeTruthy();
    await engine.waitForIdle();
  });
});
