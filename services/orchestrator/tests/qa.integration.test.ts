import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FakeCodingRuntime, FakeProvider, type FakeCodingScript } from "@atlas/agent-runtime";
import { createAgentRegistry, samplePlanOutput } from "@atlas/agents";
import type { PlannedTask, TestPlan } from "@atlas/contracts";
import {
  createProjectRepository,
  getAgentRun,
  listDefects,
  listTaskEvents,
  lockProject,
  schema,
  type AtlasDatabase,
} from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import { LocalFileStorage } from "@atlas/storage";
import { DockerBrowserRunner, LocalDockerWorkspaceProvider } from "@atlas/workspace";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { registerAgents } from "../src/agents.js";
import { DeveloperExecutionService } from "../src/developer/service.js";
import { DocumentStore, pendingDocument } from "../src/documents.js";
import { QaService, type QaConfig } from "../src/qa/service.js";
import { TaskService } from "../src/tasks/service.js";
import { WorkspaceService } from "../src/workspaces/service.js";

/**
 * Phase 6 end to end: real PostgreSQL, real Docker workspace + preview, real isolated Playwright
 * browser; scripted developer and QA planner (no model calls).
 */

const user = { type: "user", id: "local-user" } as const;
const ctx = { actor: user, correlationId: "it-qa" };
const registry = createAgentRegistry({
  provider: "fake",
  model: "claude-opus-5-5",
  overrides: { "full-stack-developer": { provider: "fake-coding", model: "claude-opus-5-5" } },
});
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const CRITERIA = ["The rooms page lists rooms", "Visitors can start a booking"];

const BUGGY = `<!doctype html><html><head><title>Hotel</title></head><body><main><h1>Our rooms</h1><ul><li>Garden room</li></ul></main></body></html>`;
const FIXED = BUGGY.replace("</ul>", '</ul><button type="button">Book now</button>');

const PLAN: TestPlan = {
  summary: "Rooms and booking",
  limitations: ["Payment is not part of this task"],
  cases: [
    {
      key: "TC1",
      title: "Rooms are listed",
      criterion: CRITERIA[0]!,
      viewport: "desktop",
      severityIfFails: "major",
      steps: [
        { action: "goto", path: "/" },
        { action: "expectVisible", target: { role: "heading", name: "Our rooms" } },
        { action: "screenshot", name: "rooms" },
      ],
    },
    {
      key: "TC2",
      title: "Book now is available",
      criterion: CRITERIA[1]!,
      viewport: "mobile",
      severityIfFails: "critical",
      steps: [
        { action: "goto", path: "/" },
        { action: "expectVisible", target: { role: "button", name: "Book now" } },
      ],
    },
  ],
};

const LIMITS = {
  cpus: 1,
  memoryMb: 512,
  pidsLimit: 128,
  tmpfsMb: 64,
  diskLimitMb: 512,
  maxCommandSeconds: 30,
  maxOutputBytes: 16_384,
};

let testDb: TestDatabase;
let db: AtlasDatabase;
let storageRoot: string;
let workspaceRoot: string;
let documents: DocumentStore;
let storage: LocalFileStorage;
let tasks: TaskService;
let provider: LocalDockerWorkspaceProvider;
let workspaces: WorkspaceService;
let browser: DockerBrowserRunner;
let agentIds: Map<string, string>;
const stacks: { qa: QaService; developer: DeveloperExecutionService }[] = [];

/** Developer that writes a buggy page for the task and, if `fixes`, the fixed page for defects. */
const developerScript =
  (fixes: boolean): FakeCodingScript =>
  async ({ call, request }) => {
    const isDefect = request.prompt.includes("Defect report");
    await call("workspace.write_file", {
      path: "index.html",
      content: isDefect && fixes ? FIXED : BUGGY,
    });
    return {
      summary: isDefect ? "Attempted fix" : "Built the page",
      status: "completed",
      deliverable: { changedFiles: ["index.html"], commandsRun: [], knownLimitations: [] },
      deliverableRefs: [],
      decisions: [],
      assumptions: [],
      risks: [],
      acceptanceResults: [],
      followUpTasks: [],
    };
  };

function stack(options: { fixes: boolean; config?: Partial<QaConfig>; planDelayMs?: number }) {
  const developer = new DeveloperExecutionService({
    db,
    documents,
    tasks,
    registry,
    workspaces,
    runtime: new FakeCodingRuntime(developerScript(options.fixes)),
    agentId: agentIds.get("full-stack-developer") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      runTimeoutMs: 120_000,
      projectBudgetUsd: 20,
    },
    logger: silent,
  });
  const planner = new FakeProvider([], {
    fallback: { output: PLAN },
    ...(options.planDelayMs ? { delayMs: options.planDelayMs } : {}),
  });
  const qa = new QaService({
    db,
    documents,
    storage,
    tasks,
    registry,
    workspaces,
    developer,
    browser,
    provider: planner,
    agentId: agentIds.get("qa-engineer") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "medium",
      maxOutputTokens: 8_000,
      projectBudgetUsd: 20,
      runTimeoutMs: 300_000,
      stepTimeoutMs: 3_000,
      caseTimeoutMs: 30_000,
      maxQaRuns: 4,
      maxFixAttempts: 2,
      scratchRoot: path.join(storageRoot, "tmp", "qa"),
      ...options.config,
    },
    logger: silent,
  });
  stacks.push({ qa, developer });
  return { qa, developer, planner };
}

async function projectInReview(fixes = true) {
  const project = await createProjectRepository(db).create(
    { name: "Hotel" },
    { actor: user, correlationId: "c" },
  );
  const sample = samplePlanOutput();
  const planned: PlannedTask = {
    id: "T1",
    title: "Rooms page",
    description: "List rooms and let visitors book",
    suggestedRole: "full-stack-developer",
    milestoneId: "M1",
    dependsOn: [],
    acceptanceCriteria: CRITERIA,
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
  const stored = await documents.store(project.id, [requirements, plan]);
  await db.transaction(async (tx) => {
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
  const s = stack({ fixes });
  await s.developer.start(task!.id, ctx);
  await s.qa.idle();
  expect((await tasks.getTask(task!.id))?.status).toBe("in_review");
  return { projectId: project.id, taskId: task!.id, ...s };
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  db = testDb.db;
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-qa-docs-"));
  workspaceRoot = await mkdtemp(path.join(tmpdir(), "atlas-qa-wsr-"));
  storage = new LocalFileStorage({ rootDir: storageRoot });
  documents = new DocumentStore(db, storage);
  tasks = new TaskService(db, documents, registry);
  agentIds = await registerAgents(db, registry);
  provider = new LocalDockerWorkspaceProvider({ workspaceRoot });
  workspaces = new WorkspaceService(
    db,
    provider,
    { limits: LIMITS, image: provider.image },
    silent,
  );
  browser = new DockerBrowserRunner();
  await browser.ensureImage();
}, 1_800_000);

afterAll(async () => {
  await Promise.allSettled(stacks.map((s) => s.qa.shutdown()));
  await Promise.allSettled(stacks.map((s) => s.developer.shutdown()));
  for (const { id } of await db.select({ id: schema.workspaces.id }).from(schema.workspaces))
    await provider.destroy(id);
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
  await rm(workspaceRoot, { recursive: true, force: true });
});

describe("QA verification and defects", () => {
  it(
    "finds a defect with evidence, routes it to the developer, and verifies the fix independently",
    { timeout: 300_000 },
    async () => {
      const { projectId, taskId, qa, developer, planner } = await projectInReview();

      const first = await qa.start(taskId, { autoFix: false, replan: false }, ctx);
      await qa.idle();
      expect(await getAgentRun(db, first.agentRunId)).toMatchObject({
        status: "completed",
        outcome: "qa_failed",
        taskId,
      });
      expect((await tasks.getTask(taskId))?.status).toBe("in_review");

      // One defect, with reproduction steps, expected/actual, and stored evidence.
      const [defect] = await qa.listDefects({ sourceTaskId: taskId });
      expect(defect).toMatchObject({
        testCaseKey: "TC2",
        severity: "critical",
        status: "open",
        expected: 'the button "Book now" is visible',
        fixAttempts: 0,
      });
      expect(defect?.reproductionSteps).toEqual([
        "Use a mobile viewport (390×844)",
        "Open /",
        'the button "Book now" is visible',
      ]);
      expect(defect?.actual).toMatch(/Expected button "Book now" to be visible/);
      const artifacts = await qa.listArtifacts({ taskId });
      expect(artifacts.map((a) => a.name)).toEqual(
        expect.arrayContaining(["TC1-rooms.png", "TC2-failure.png", "TC2-trace.zip"]),
      );
      expect(defect?.evidence.artifactIds).toHaveLength(2);
      for (const id of defect!.evidence.artifactIds) {
        const found = await qa.getArtifact(id);
        const bytes = await found!.content();
        const magic = found!.artifact.contentType === "image/png" ? "\x89PNG" : "PK";
        expect(bytes.subarray(0, magic.length).toString("latin1")).toBe(magic);
      }

      // The defect task is the developer's, references the defect, and works on the parent branch.
      const defectTask = await tasks.getTask(defect!.defectTaskId);
      expect(defectTask).toMatchObject({
        kind: "defect",
        parentTaskId: taskId,
        status: "ready",
        planKey: "T1-TC2",
      });
      expect(defectTask?.owner?.agentKey).toBe("full-stack-developer");
      expect(defectTask?.acceptanceCriteria).toEqual([
        "QA test case TC2 passes: Book now is available",
      ]);
      const handoff = await tasks.buildHandoff(defect!.defectTaskId, "c");
      expect(handoff.contextRefs.map((r) => r.type)).toEqual(
        expect.arrayContaining(["task", "defect", "artifact", "document"]),
      );
      expect(handoff.contextRefs.find((r) => r.type === "defect")?.idOrPath).toBe(defect?.id);

      // Criteria come from the browser: TC1 passed, TC2 failed.
      const [report] = await db
        .select()
        .from(schema.documents)
        .where(
          and(eq(schema.documents.projectId, projectId), eq(schema.documents.type, "qa_report")),
        );
      const content = (await documents.readJson(report!)) as {
        acceptanceResults: { result: string }[];
        passed: boolean;
      };
      expect(content.acceptanceResults.map((r) => r.result)).toEqual(["pass", "fail"]);
      expect(content.passed).toBe(false);

      // The developer fixes it on the parent's branch; then QA verifies with the same plan.
      await developer.start(defect!.defectTaskId, ctx);
      await qa.idle();
      expect((await tasks.getTask(defect!.defectTaskId))?.status).toBe("in_review");
      const calls = planner.requests.length;
      const second = await qa.start(taskId, { autoFix: false, replan: false }, ctx);
      await qa.idle();
      expect(planner.requests).toHaveLength(calls);
      expect(await getAgentRun(db, second.agentRunId)).toMatchObject({ outcome: "qa_passed" });

      expect(await qa.getDefect(defect!.id)).toMatchObject({
        status: "verified",
        lastCheckedRunId: second.agentRunId,
      });
      expect(await tasks.getTask(defect!.defectTaskId)).toMatchObject({ status: "completed" });
      const done = await tasks.getTask(taskId);
      expect(done?.status).toBe("completed");
      expect(done?.completionEvidence?.acceptanceResults.map((r) => r.result)).toEqual([
        "pass",
        "pass",
      ]);
      const events = (await listTaskEvents(db, taskId)).map((e) => e.eventType);
      expect(events).toEqual(expect.arrayContaining(["task.defect_reported", "task.qa_completed"]));
    },
  );

  it("runs the bounded loop automatically until QA passes", { timeout: 300_000 }, async () => {
    const { taskId, qa } = await projectInReview(true);
    const started = await qa.start(taskId, { autoFix: true, replan: false }, ctx);
    expect(started.qaLoopId).not.toBeNull();
    await qa.idle();
    expect(await qa.getLoop(started.qaLoopId!)).toMatchObject({ status: "passed", qaRuns: 2 });
    expect((await tasks.getTask(taskId))?.status).toBe("completed");
  });

  it(
    "escalates when fixes keep failing, leaving the task in review",
    { timeout: 300_000 },
    async () => {
      const { taskId, qa } = await projectInReview(false);
      const { qaLoopId } = await qa.start(taskId, { autoFix: true, replan: false }, ctx);
      await qa.idle();
      const loop = await qa.getLoop(qaLoopId!);
      expect(loop).toMatchObject({ status: "escalated" });
      expect(loop?.escalationReason).toMatch(/TC2 still fails after 2 fix attempt\(s\)/);
      const [defect] = await listDefects(db, { sourceTaskId: taskId });
      expect(defect).toMatchObject({ status: "escalated", fixAttempts: 2 });
      expect((await tasks.getTask(defect!.defectTaskId))?.status).toBe("failed");
      expect((await tasks.getTask(taskId))?.status).toBe("in_review");
      expect((await listTaskEvents(db, taskId)).map((e) => e.eventType)).toContain(
        "task.escalated",
      );
    },
  );

  it(
    "a shutdown mid-run fails the run as interrupted, and a restarted service settles the loop (Phase 11)",
    { timeout: 300_000 },
    async () => {
      const { taskId } = await projectInReview(true);
      const first = stack({ fixes: true, planDelayMs: 5_000 });
      const { agentRunId, qaLoopId } = await first.qa.start(
        taskId,
        { autoFix: true, replan: false },
        ctx,
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      await first.qa.shutdown();
      const run = await getAgentRun(db, agentRunId);
      expect(run?.status).toBe("failed");
      expect(run?.error).toMatchObject({ failureClass: "interrupted", retryable: true });
      expect(await first.qa.getLoop(qaLoopId!)).toMatchObject({ status: "active" });

      // A new process: nothing in memory, the loop is advanced from persisted state.
      const second = stack({ fixes: true });
      expect(await second.qa.recover()).toContain(qaLoopId);
      await second.qa.idle();
      const loop = await second.qa.getLoop(qaLoopId!);
      expect(["passed", "escalated"]).toContain(loop?.status);
      const runs = await db
        .select({ status: schema.agentRuns.status })
        .from(schema.agentRuns)
        .where(eq(schema.agentRuns.taskId, taskId));
      // Nothing is left running.
      expect(runs.every((r) => ["completed", "failed", "cancelled"].includes(r.status))).toBe(true);
    },
  );

  it("escalates when the QA run limit is reached", { timeout: 300_000 }, async () => {
    // One QA run allowed: the fix is made but cannot be verified within the limit.
    const { taskId } = await projectInReview(true);
    const s = stack({ fixes: true, config: { maxQaRuns: 1 } });
    const { qaLoopId } = await s.qa.start(taskId, { autoFix: true, replan: false }, ctx);
    await s.qa.idle();
    expect(await s.qa.getLoop(qaLoopId!)).toMatchObject({
      status: "escalated",
      escalationReason: "QA run limit reached (1)",
      qaRuns: 1,
    });
    expect((await tasks.getTask(taskId))?.status).toBe("in_review");
  });

  it(
    "only verifies tasks in review, never defect tasks, and never while the branch is busy",
    { timeout: 300_000 },
    async () => {
      const { taskId, qa } = await projectInReview(true);
      await qa.start(taskId, { autoFix: false, replan: false }, ctx);
      await expect(qa.start(taskId, { autoFix: false, replan: false }, ctx)).rejects.toMatchObject({
        code: "conflict",
      });
      await qa.idle();
      const [defect] = await qa.listDefects({ sourceTaskId: taskId });
      await expect(
        qa.start(defect!.defectTaskId, { autoFix: false, replan: false }, ctx),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        qa.start(randomUUID(), { autoFix: false, replan: false }, ctx),
      ).rejects.toMatchObject({ code: "not_found" });
    },
  );
});
