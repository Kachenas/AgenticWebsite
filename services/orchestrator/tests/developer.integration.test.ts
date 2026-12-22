import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FakeCodingRuntime, type FakeCodingScript } from "@atlas/agent-runtime";
import { createAgentRegistry, samplePlanOutput } from "@atlas/agents";
import type { PlannedTask, Task } from "@atlas/contracts";
import {
  createProjectRepository,
  getAgentRun,
  listToolCalls,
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
import { ToolExecutor } from "@atlas/tools";
import { LocalDockerWorkspaceProvider, REPO_DIR } from "@atlas/workspace";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { registerAgents } from "../src/agents.js";
import { DeveloperCommandError, DeveloperExecutionService } from "../src/developer/service.js";
import { DocumentStore, pendingDocument } from "../src/documents.js";
import { toAgentRunDtos } from "../src/dto.js";
import { TaskService } from "../src/tasks/service.js";
import { WorkspaceService } from "../src/workspaces/service.js";

/**
 * Phase 5 end to end: real PostgreSQL, real Docker workspace, fake coding runtime (no model calls).
 */

const user = { type: "user", id: "local-user" } as const;
const ctx = { actor: user, correlationId: "it-developer" };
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
  maxCommandSeconds: 30,
  maxOutputBytes: 16 * 1024,
};
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

let testDb: TestDatabase;
let db: AtlasDatabase;
let storageRoot: string;
let workspaceRoot: string;
let documents: DocumentStore;
let tasks: TaskService;
let provider: LocalDockerWorkspaceProvider;
let workspaces: WorkspaceService;
let agentIds: Map<string, string>;
const services: DeveloperExecutionService[] = [];

function developer(script: FakeCodingScript, budget = 20): DeveloperExecutionService {
  const service = new DeveloperExecutionService({
    db,
    documents,
    tasks,
    registry,
    workspaces,
    runtime: new FakeCodingRuntime(script),
    agentId: agentIds.get("full-stack-developer") ?? "",
    config: {
      model: "claude-opus-5-5",
      effort: "high",
      runTimeoutMs: 120_000,
      projectBudgetUsd: budget,
    },
    logger: silent,
  });
  services.push(service);
  return service;
}

const planned = (
  id: string,
  role: PlannedTask["suggestedRole"],
  dependsOn: string[] = [],
): PlannedTask => ({
  id,
  title: `Build ${id}`,
  description: `Implement ${id}`,
  suggestedRole: role,
  milestoneId: "M1",
  dependsOn,
  acceptanceCriteria: [`${id} page renders`, `${id} is responsive`],
});

async function approvedProject(plannedTasks: PlannedTask[]) {
  const project = await createProjectRepository(db).create(
    { name: "Hotel" },
    { actor: user, correlationId: "c" },
  );
  const sample = samplePlanOutput();
  const requirements = pendingDocument("requirements", "Requirements", {
    summary: "Boutique hotel site",
    requirements: sample.requirements,
  });
  const plan = pendingDocument("project_plan", "Plan", {
    summary: "s",
    requirementsDocumentId: requirements.id,
    plan: { milestones: sample.plan?.milestones, tasks: plannedTasks },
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
  const list = await tasks.listTasks(project.id);
  return { projectId: project.id, byKey: new Map(list.map((t) => [t.planKey ?? "", t])) };
}

function byKey(map: Map<string, Task>, key: string): Task {
  const found = map.get(key);
  if (!found) throw new Error(`no task ${key}`);
  return found;
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const parse = (text: string) =>
  JSON.parse(text) as { error?: { code: string }; content?: string; exitCode?: number };

function output(overrides: Record<string, unknown> = {}) {
  return {
    summary: "Implemented",
    status: "completed",
    deliverable: { changedFiles: ["src/index.html"], commandsRun: [], knownLimitations: [] },
    deliverableRefs: [],
    decisions: [],
    assumptions: [],
    risks: [],
    acceptanceResults: [],
    followUpTasks: [],
    ...overrides,
  };
}

async function git(workspaceId: string, args: string[]) {
  return provider.execute(workspaceId, {
    argv: ["git", ...args],
    timeoutMs: 20_000,
    maxOutputBytes: 64 * 1024,
  });
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  db = testDb.db;
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-dev-docs-"));
  workspaceRoot = await mkdtemp(path.join(tmpdir(), "atlas-dev-ws-"));
  documents = new DocumentStore(db, new LocalFileStorage({ rootDir: storageRoot }));
  tasks = new TaskService(db, documents, registry);
  agentIds = await registerAgents(db, registry);
  provider = new LocalDockerWorkspaceProvider({ workspaceRoot });
  workspaces = new WorkspaceService(
    db,
    provider,
    { limits: LIMITS, image: provider.image },
    silent,
  );
});

afterAll(async () => {
  await Promise.allSettled(services.map((s) => s.shutdown()));
  for (const id of await provider.listManaged().catch(() => [])) {
    const [row] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
    if (row) await provider.destroy(id);
  }
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
  await rm(workspaceRoot, { recursive: true, force: true });
});

describe("developer execution", () => {
  it("implements a ready task on its branch, audits every tool call, and moves the task to review", async () => {
    const { projectId, byKey: tasksByKey } = await approvedProject([
      planned("T1", "full-stack-developer"),
    ]);
    const t1 = byKey(tasksByKey, "T1");
    const service = developer(async ({ call }) => {
      await call("workspace.write_file", { path: "src/index.html", content: "<h1>Rooms</h1>\n" });
      const node = parse(
        (await call("workspace.execute_command", { command: ["node", "-e", "console.log(1+1)"] }))
          .text,
      );
      expect(node.exitCode).toBe(0);
      expect(
        parse((await call("workspace.read_file", { path: "src/index.html" })).text).content,
      ).toBe("<h1>Rooms</h1>\n");
      await call("workspace.git_diff", {});
      // Claims a file it never changed, and passing criteria it never checked.
      return output({
        deliverable: {
          changedFiles: ["src/index.html", "README.md"],
          commandsRun: [{ command: "node -e", exitCode: 0, summary: "2" }],
          knownLimitations: [],
        },
        acceptanceResults: t1.acceptanceCriteria.map((criterion) => ({
          criterion,
          result: "pass",
          evidence: "trust me",
        })),
      });
    });

    const started = await service.start(t1.id, ctx);
    expect(started.status).toBe("queued");
    expect((await tasks.getTask(t1.id))?.status).toBe("in_progress");
    await service.idle();

    const run = await getAgentRun(db, started.agentRunId);
    expect(run).toMatchObject({
      status: "completed",
      outcome: "implemented",
      taskId: t1.id,
      provider: "fake-coding",
    });
    // Agent claims are not evidence: review, not completion.
    expect((await tasks.getTask(t1.id))?.status).toBe("in_review");

    const calls = await listToolCalls(db, started.agentRunId);
    expect(calls.map((c) => [c.toolName, c.status])).toEqual([
      ["workspace.write_file", "succeeded"],
      ["workspace.execute_command", "succeeded"],
      ["workspace.read_file", "succeeded"],
      ["workspace.git_diff", "succeeded"],
    ]);
    expect(calls[0]?.inputSummary).toMatchObject({ path: "src/index.html", bytes: 15 });
    expect(JSON.stringify(calls[0]?.inputSummary)).not.toContain("Rooms");
    expect(calls[1]?.outputSummary).toMatchObject({ exitCode: 0, stdoutTail: "2\n" });

    const [report] = await db
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.projectId, projectId),
          eq(schema.documents.type, "implementation_report"),
        ),
      );
    const content = (await documents.readJson(report!)) as Record<string, unknown>;
    expect(content).toMatchObject({
      branch: "atlas/task-t1",
      changedFiles: ["src/index.html"],
      claimedButUnchanged: ["README.md"],
      toolCalls: { total: 4, denied: 0, failed: 0 },
    });
    expect(content["commit"]).toMatch(/^[0-9a-f]{40}$/);

    const workspaceId = run?.input["workspaceId"] as string;
    const log = await git(workspaceId, ["-C", REPO_DIR, "log", "--format=%s", "atlas/task-t1"]);
    expect(log.stdout).toContain("atlas(T1): Build T1");
    expect((await git(workspaceId, ["-C", REPO_DIR, "ls-files"])).stdout.trim()).toBe("");
    expect(
      await readFile(
        path.join(workspaceRoot, workspaceId, "worktrees", "task-t1", "src", "index.html"),
        "utf8",
      ),
    ).toBe("<h1>Rooms</h1>\n");

    const [dto] = await toAgentRunDtos(db, [{ ...run!, agentKey: "full-stack-developer" }]);
    expect(dto?.input).toMatchObject({
      kind: "developer_task",
      branch: "atlas/task-t1",
      workspaceId,
    });
    expect(dto?.outputDocumentIds).toEqual([report?.id]);

    const [usage] = await db
      .select()
      .from(schema.modelUsage)
      .where(eq(schema.modelUsage.agentRunId, started.agentRunId));
    expect(usage).toMatchObject({
      provider: "fake-coding",
      purpose: "developer_run",
      succeeded: true,
    });

    const audit = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.projectId, projectId));
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["workspace.created", "workspace.started", "task.status_changed"]),
    );
  });

  it("refuses commands that need approval or escape the workspace, records each denial, and blocks on request", async () => {
    const { projectId, byKey: tasksByKey } = await approvedProject([
      planned("T1", "full-stack-developer"),
    ]);
    const t1 = byKey(tasksByKey, "T1");
    const codes: string[] = [];
    const service = developer(async ({ call }) => {
      for (const [name, input] of [
        ["workspace.execute_command", { command: ["npm", "install", "left-pad"] }],
        ["workspace.execute_command", { command: ["sh", "-c", "cat /etc/passwd"] }],
        ["workspace.execute_command", { command: ["git", "push", "origin", "main"] }],
        ["workspace.read_file", { path: "../../repo/.git/config" }],
        ["workspace.write_file", { path: "/etc/passwd", content: "x" }],
        ["workspace.write_file", { path: 42 }],
      ] as const) {
        const result = await call(name, input);
        expect(result.isError).toBe(true);
        codes.push(parse(result.text).error?.code ?? "");
      }
      return output({
        status: "blocked",
        summary: "Needs approval to install dependencies",
        deliverable: { changedFiles: [], commandsRun: [], knownLimitations: [] },
      });
    });
    const { agentRunId } = await service.start(t1.id, ctx);
    await service.idle();

    expect(codes).toEqual([
      "requires_approval",
      "permission_denied",
      "permission_denied",
      "outside_workspace",
      "invalid_path",
      "invalid_input",
    ]);
    const calls = await listToolCalls(db, agentRunId);
    expect(calls.map((c) => c.status)).toEqual([
      "denied",
      "denied",
      "denied",
      "failed",
      "failed",
      "failed",
    ]);
    expect(calls[0]?.inputSummary).toMatchObject({ command: ["npm", "install", "left-pad"] });
    const approvals = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.projectId, projectId),
          eq(schema.auditLogs.action, "workspace.command_requires_approval"),
        ),
      );
    expect(approvals).toHaveLength(1);
    expect(await getAgentRun(db, agentRunId)).toMatchObject({
      status: "completed",
      outcome: "blocked",
    });
    expect((await tasks.getTask(t1.id))?.status).toBe("blocked");
  });

  it("enforces authorization outside the prompt: role allowlists, inactive runs, and other workspaces", async () => {
    const { projectId, byKey: tasksByKey } = await approvedProject([
      planned("T1", "full-stack-developer"),
    ]);
    const t1 = byKey(tasksByKey, "T1");
    const service = developer(async ({ call }) => {
      await call("workspace.git_status", {});
      return output({ deliverable: { changedFiles: [], commandsRun: [], knownLimitations: [] } });
    });
    const { agentRunId } = await service.start(t1.id, ctx);
    await service.idle();
    const run = await getAgentRun(db, agentRunId);
    const workspace = await workspaces.get(run?.input["workspaceId"] as string);
    const executorContext = { workspaceId: workspace!.id, root: "/workspace/worktrees/task-t1" };
    const session = workspaces.session(workspace!, executorContext.root);
    const base = {
      projectId,
      taskId: t1.id,
      agentRunId,
      agentId: agentIds.get("full-stack-developer") ?? "",
      workspaceId: workspace!.id,
      correlationId: "c",
    };

    // The run is finished: even the developer's own tools are refused now.
    const late = await new ToolExecutor(
      db,
      registry.get("full-stack-developer"),
      session,
      base,
    ).call("workspace.write_file", { path: "late.txt", content: "x" });
    expect(late).toMatchObject({ ok: false, error: { code: "permission_denied" } });

    // A reviewer may not modify source or run commands, whatever its prompt says.
    const reviewer = new ToolExecutor(db, registry.get("code-reviewer"), session, base);
    expect(await reviewer.call("workspace.write_file", { path: "x", content: "x" })).toMatchObject({
      ok: false,
      error: { code: "permission_denied" },
    });
    expect(reviewer.available().map((t) => t.name)).not.toContain("workspace.write_file");
    expect(await reviewer.call("deploy.production", {})).toMatchObject({
      ok: false,
      error: { code: "not_available" },
    });

    // Another project's identity cannot use this workspace.
    const other = await approvedProject([planned("T9", "full-stack-developer")]);
    const foreign = new ToolExecutor(db, registry.get("full-stack-developer"), session, {
      ...base,
      projectId: other.projectId,
    });
    expect(await foreign.call("workspace.read_file", { path: "src/index.html" })).toMatchObject({
      ok: false,
      error: { code: "permission_denied" },
    });

    const denied = (await listToolCalls(db, agentRunId)).filter((c) => c.status === "denied");
    expect(denied.map((c) => c.toolName)).toEqual([
      "workspace.write_file",
      "workspace.write_file",
      "deploy.production",
      "workspace.read_file",
    ]);
  });

  it("cancels a run mid-command, keeps the uncommitted work, and resumes it on retry", async () => {
    const { byKey: tasksByKey } = await approvedProject([planned("T1", "full-stack-developer")]);
    const t1 = byKey(tasksByKey, "T1");
    const slow = developer(async ({ call }) => {
      await call("workspace.write_file", { path: "wip.txt", content: "half done" });
      await call("workspace.execute_command", {
        command: ["node", "-e", "setTimeout(()=>{},60000)"],
      });
      return output();
    });
    const { agentRunId } = await slow.start(t1.id, ctx);
    await waitFor(async () => (await listToolCalls(db, agentRunId)).length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const started = Date.now();
    await slow.cancel(agentRunId);
    expect(Date.now() - started).toBeLessThan(15_000);

    expect(await getAgentRun(db, agentRunId)).toMatchObject({
      status: "cancelled",
      error: { failureClass: "cancelled" },
    });
    const task = await tasks.getTask(t1.id);
    expect(task?.status).toBe("blocked");
    const events = await tasks.listEvents(t1.id);
    expect(JSON.stringify(events.at(-1)?.payload)).toMatch(
      /uncommitted change\(s\) kept on atlas\/task-t1/,
    );

    // Retry: the same worktree, with the interrupted work, is reused.
    await tasks.transition(t1.id, { to: "ready", reason: "retry" }, ctx);
    let resumed = "";
    const retry = developer(async ({ call }) => {
      resumed = parse((await call("workspace.read_file", { path: "wip.txt" })).text).content ?? "";
      await call("workspace.write_file", { path: "wip.txt", content: "done" });
      return output({
        deliverable: { changedFiles: ["wip.txt"], commandsRun: [], knownLimitations: [] },
      });
    });
    await retry.start(t1.id, ctx);
    await retry.idle();
    expect(resumed).toBe("half done");
    expect((await tasks.getTask(t1.id))?.status).toBe("in_review");
  });

  it("recovers after a restart: blocks orphaned tasks and recreates a lost container with files intact", async () => {
    const { byKey: tasksByKey } = await approvedProject([planned("T1", "full-stack-developer")]);
    const t1 = byKey(tasksByKey, "T1");
    let release: () => void = () => undefined;
    const hanging = developer(async ({ call }) => {
      await call("workspace.write_file", { path: "keep.txt", content: "survives" });
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return output();
    });
    const { agentRunId } = await hanging.start(t1.id, ctx);
    await waitFor(async () => (await listToolCalls(db, agentRunId)).length >= 1);
    const workspaceId = (await getAgentRun(db, agentRunId))?.input["workspaceId"] as string;

    // Simulate the process dying: startup marks the run interrupted and the container is gone.
    await db
      .update(schema.agentRuns)
      .set({
        status: "failed",
        endedAt: new Date(),
        error: {
          failureClass: "interrupted",
          code: "interrupted",
          message: "restart",
          retryable: true,
        },
      })
      .where(eq(schema.agentRuns.id, agentRunId));
    await provider.destroy(workspaceId);

    const fresh = developer(() => Promise.resolve(output()));
    expect(await fresh.recover()).toEqual([t1.id]);
    expect((await tasks.getTask(t1.id))?.status).toBe("blocked");
    expect(await workspaces.reconcile()).toContain(workspaceId);
    expect((await workspaces.get(workspaceId))?.status).toBe("stopped");

    const again = await workspaces.ensureForProject((await tasks.getTask(t1.id))!.projectId, ctx);
    expect(again).toMatchObject({ id: workspaceId, status: "ready" });
    const keep = await provider.execute(workspaceId, {
      argv: ["cat", "/workspace/worktrees/task-t1/keep.txt"],
      timeoutMs: 10_000,
      maxOutputBytes: 1_024,
    });
    expect(keep.stdout).toBe("survives");
    release();
    await hanging.idle();
  });

  it("only starts ready developer tasks within budget, one run per project at a time", async () => {
    const { byKey: tasksByKey } = await approvedProject([
      planned("T1", "full-stack-developer"),
      planned("T2", "full-stack-developer"),
      planned("T3", "full-stack-developer", ["T1"]),
      planned("T4", "ui-ux-designer"),
    ]);
    const service = developer(() => new Promise(() => undefined));
    await expect(service.start(byKey(tasksByKey, "T4").id, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(service.start(byKey(tasksByKey, "T3").id, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      developer(() => Promise.resolve(output()), 0).start(byKey(tasksByKey, "T1").id, ctx),
    ).rejects.toMatchObject({ code: "budget_exceeded" });
    await expect(service.start(randomUUID(), ctx)).rejects.toBeInstanceOf(DeveloperCommandError);

    const first = await service.start(byKey(tasksByKey, "T1").id, ctx);
    await expect(service.start(byKey(tasksByKey, "T2").id, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
    expect((await tasks.getTask(byKey(tasksByKey, "T2").id))?.status).toBe("ready");
    await service.cancel(first.agentRunId);
  });

  it("destroys the container but keeps workspace files, and refuses while a run is active", async () => {
    const { projectId, byKey: tasksByKey } = await approvedProject([
      planned("T1", "full-stack-developer"),
    ]);
    const t1 = byKey(tasksByKey, "T1");
    let release: () => void = () => undefined;
    const service = developer(async ({ call }) => {
      await call("workspace.write_file", { path: "page.html", content: "<p>kept</p>" });
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return output({
        deliverable: { changedFiles: ["page.html"], commandsRun: [], knownLimitations: [] },
      });
    });
    const { agentRunId } = await service.start(t1.id, ctx);
    await waitFor(async () => (await listToolCalls(db, agentRunId)).length >= 1);
    const workspaceId = (await getAgentRun(db, agentRunId))?.input["workspaceId"] as string;
    await expect(workspaces.destroy(workspaceId, ctx)).rejects.toMatchObject({ code: "conflict" });
    release();
    await service.idle();

    const destroyed = await workspaces.destroy(workspaceId, ctx);
    expect(destroyed.status).toBe("destroyed");
    expect((await provider.getStatus(workspaceId)).state).toBe("missing");
    expect(
      await readFile(
        path.join(workspaceRoot, workspaceId, "worktrees", "task-t1", "page.html"),
        "utf8",
      ),
    ).toBe("<p>kept</p>");
    expect((await workspaces.destroy(workspaceId, ctx)).status).toBe("destroyed");
    // A destroyed workspace is not live: the project can get a new one.
    const next = await workspaces.ensureForProject(projectId, ctx);
    expect(next.id).not.toBe(workspaceId);
    await provider.destroy(next.id);
  });
});
