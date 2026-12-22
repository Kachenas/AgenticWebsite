import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createAgentRegistry, samplePlanOutput } from "@atlas/agents";
import type { PlannedTask, Task } from "@atlas/contracts";
import {
  createProjectRepository,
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
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { registerAgents } from "../src/agents.js";
import { DocumentStore, pendingDocument } from "../src/documents.js";
import { TaskCommandError, TaskService } from "../src/tasks/service.js";

const user = { type: "user", id: "local-user" } as const;
const ctx = { actor: user, correlationId: "it-tasks" };
const registry = createAgentRegistry({ provider: "fake", model: "claude-opus-5-5" });

let testDb: TestDatabase;
let db: AtlasDatabase;
let storageRoot: string;
let documents: DocumentStore;
let service: TaskService;

const task = (
  id: string,
  role: PlannedTask["suggestedRole"],
  dependsOn: string[],
): PlannedTask => ({
  id,
  title: `Task ${id}`,
  description: `Do ${id}`,
  suggestedRole: role,
  milestoneId: "M1",
  dependsOn,
  acceptanceCriteria: [`${id} criterion A`, `${id} criterion B`],
});

/** Diamond: T1 → (T2, T3) → T4, plus an unrelated T5. */
const DIAMOND = [
  task("T1", "ui-ux-designer", []),
  task("T2", "software-architect", ["T1"]),
  task("T3", "full-stack-developer", ["T2"]),
  task("T4", "qa-engineer", ["T2", "T3"]),
  task("T5", "code-reviewer", []),
];

/** Store a brief, requirements, and plan, then create tasks as the approved workflow would. */
async function approvedProject(tasks: PlannedTask[] = DIAMOND) {
  const project = await createProjectRepository(db).create(
    { name: "Tasks" },
    { actor: user, correlationId: "c" },
  );
  const sample = samplePlanOutput();
  const brief = pendingDocument("brief", "Brief", { brief: "SECRET BRIEF CONTENT" });
  const requirements = pendingDocument("requirements", "Requirements", {
    summary: "s",
    requirements: sample.requirements,
  });
  const plan = pendingDocument("project_plan", "Plan", {
    summary: "s",
    requirementsDocumentId: requirements.id,
    plan: { milestones: sample.plan?.milestones, tasks },
  });
  const stored = await documents.store(project.id, [brief, requirements, plan]);
  const result = await db.transaction(async (tx) => {
    await lockProject(tx, project.id);
    await documents.insert(tx, project.id, stored, null, user);
    return service.createFromApprovedPlan(tx, {
      projectId: project.id,
      workflowRunId: await workflowRun(tx, project.id),
      planDocumentId: plan.id,
      correlationId: "c",
    });
  });
  const list = await service.listTasks(project.id);
  const byKey = new Map(list.map((t) => [t.planKey ?? "", t]));
  return {
    projectId: project.id,
    planId: plan.id,
    briefId: brief.id,
    requirementsId: requirements.id,
    result,
    byKey,
  };
}

async function workflowRun(
  tx: Parameters<Parameters<AtlasDatabase["transaction"]>[0]>[0],
  projectId: string,
) {
  const [row] = await tx
    .insert(schema.workflowRuns)
    .values({ projectId, graphName: "test", threadId: randomUUID(), status: "completed" })
    .returning({ id: schema.workflowRuns.id });
  return row?.id ?? "";
}

function key(t: Map<string, Task>, k: string): Task {
  const found = t.get(k);
  if (!found) throw new Error(`no task ${k}`);
  return found;
}

const passAll = (t: Task) => ({
  acceptanceResults: t.acceptanceCriteria.map((criterion) => ({
    criterion,
    result: "pass" as const,
    evidence: "verified in test",
  })),
  deliverableRefs: [`doc:${t.planKey ?? ""}-output`],
});

async function complete(t: Task) {
  await service.transition(t.id, { to: "in_progress" }, ctx);
  return service.transition(t.id, { to: "completed", evidence: passAll(t) }, ctx);
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  db = testDb.db;
  storageRoot = await mkdtemp(path.join(tmpdir(), "atlas-tasks-"));
  documents = new DocumentStore(db, new LocalFileStorage({ rootDir: storageRoot }));
  service = new TaskService(db, documents, registry);
  await registerAgents(db, registry);
});

afterAll(async () => {
  await testDb.destroy();
  await rm(storageRoot, { recursive: true, force: true });
});

describe("creating tasks from an approved plan", () => {
  it("creates owned tasks with dependencies, initial statuses, and events", async () => {
    const { byKey, result, projectId } = await approvedProject();
    expect(result.created).toBe(5);
    expect([...byKey.values()].map((t) => [t.planKey, t.status, t.owner?.agentKey])).toEqual([
      ["T1", "ready", "ui-ux-designer"],
      ["T2", "pending", "software-architect"],
      ["T3", "pending", "full-stack-developer"],
      ["T4", "pending", "qa-engineer"],
      ["T5", "ready", "code-reviewer"],
    ]);
    expect(key(byKey, "T4").dependsOn.sort()).toEqual(
      [key(byKey, "T2").id, key(byKey, "T3").id].sort(),
    );
    expect(key(byKey, "T2").dependents.sort()).toEqual(
      [key(byKey, "T3").id, key(byKey, "T4").id].sort(),
    );

    const events = await listTaskEvents(db, key(byKey, "T1").id);
    expect(events.map((e) => e.eventType)).toEqual(["task.created"]);
    const audit = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.projectId, projectId),
          eq(schema.auditLogs.action, "tasks.created"),
        ),
      );
    expect(audit).toHaveLength(1);
  });

  it("is idempotent for the same plan", async () => {
    const { planId, projectId } = await approvedProject();
    const again = await db.transaction((tx) =>
      service.createFromApprovedPlan(tx, {
        projectId,
        workflowRunId: randomUUID(),
        planDocumentId: planId,
        correlationId: "c",
      }),
    );
    expect(again.created).toBe(0);
    expect(await service.listTasks(projectId)).toHaveLength(5);
  });

  it.each([
    [
      "a cycle",
      [task("T1", "ui-ux-designer", ["T2"]), task("T2", "ui-ux-designer", ["T1"])],
      /cycle/,
    ],
    ["an unknown dependency", [task("T1", "ui-ux-designer", ["T9"])], /invalid dependencies/],
    ["a self-dependency", [task("T1", "ui-ux-designer", ["T1"])], /invalid dependencies/],
  ])("rejects a plan with %s and creates nothing", async (_label, tasks, message) => {
    await expect(approvedProject(tasks)).rejects.toThrow(message);
  });
});

describe("status transitions", () => {
  it("enforces dependencies, evidence, and promotes dependents only when all are complete", async () => {
    const { byKey } = await approvedProject();
    const [t1, t2, t3, t4] = ["T1", "T2", "T3", "T4"].map((k) => key(byKey, k));

    await expect(service.transition(t2!.id, { to: "in_progress" }, ctx)).rejects.toThrow(
      TaskCommandError,
    );
    await expect(service.transition(t2!.id, { to: "in_progress" }, ctx)).rejects.toThrow(
      /Cannot move a task from pending/,
    );
    await expect(service.transition(t1!.id, { to: "completed" }, ctx)).rejects.toMatchObject({
      code: "conflict",
    });

    await service.transition(t1!.id, { to: "in_progress" }, ctx);
    await expect(service.transition(t1!.id, { to: "completed" }, ctx)).rejects.toMatchObject({
      code: "validation_error",
    });

    const failing = passAll(t1!);
    failing.acceptanceResults[1]!.result = "pass";
    failing.acceptanceResults.pop();
    await expect(
      service.transition(t1!.id, { to: "completed", evidence: failing }, ctx),
    ).rejects.toMatchObject({
      code: "validation_error",
      issues: [{ message: 'no result for "T1 criterion B"' }],
    });

    const notRun = passAll(t1!);
    notRun.acceptanceResults[0]!.result = "not_run" as "pass";
    await expect(
      service.transition(t1!.id, { to: "completed", evidence: notRun }, ctx),
    ).rejects.toMatchObject({
      code: "validation_error",
    });

    const done = await service.transition(t1!.id, { to: "completed", evidence: passAll(t1!) }, ctx);
    expect(done).toMatchObject({ status: "completed" });
    expect(done.completedAt).not.toBeNull();
    expect(done.completionEvidence?.deliverableRefs).toEqual(["doc:T1-output"]);
    expect((await service.getTask(t2!.id))?.status).toBe("ready");

    await complete((await service.getTask(t2!.id))!);
    expect((await service.getTask(t3!.id))?.status).toBe("ready");
    expect((await service.getTask(t4!.id))?.status).toBe("pending"); // still waits for T3

    await complete((await service.getTask(t3!.id))!);
    expect((await service.getTask(t4!.id))?.status).toBe("ready");

    const t2Events = (await service.listEvents(t2!.id)).map((e) => [
      e.eventType,
      e.payload["to"],
      e.actor.type,
    ]);
    expect(t2Events).toEqual([
      ["task.created", undefined, "system"],
      ["task.status_changed", "ready", "system"],
      ["task.status_changed", "in_progress", "user"],
      ["task.status_changed", "completed", "user"],
    ]);
    await expect(service.transition(t1!.id, { to: "in_progress" }, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
  });
});

describe("dependency edits", () => {
  it("rejects cycles, self-dependencies, duplicates, and cross-project dependencies", async () => {
    const { byKey } = await approvedProject();
    const other = await approvedProject();
    const [t1, t3, t5] = ["T1", "T3", "T5"].map((k) => key(byKey, k));

    await expect(service.addDependency(t1!.id, t3!.id, ctx)).rejects.toMatchObject({
      code: "validation_error",
      message: expect.stringMatching(/cycle: T1 → T3 → T2 → T1/) as unknown,
    });
    await expect(service.addDependency(t1!.id, t1!.id, ctx)).rejects.toMatchObject({
      code: "validation_error",
    });
    await expect(service.addDependency(key(byKey, "T2").id, t1!.id, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      service.addDependency(t5!.id, key(other.byKey, "T1").id, ctx),
    ).rejects.toMatchObject({
      code: "validation_error",
    });

    // A valid dependency on an incomplete task moves a ready task back to pending.
    const updated = await service.addDependency(t5!.id, t3!.id, ctx);
    expect(updated).toMatchObject({ status: "pending", dependsOn: [t3!.id] });

    // Removing it makes T5 ready again.
    expect(await service.removeDependency(t5!.id, t3!.id, ctx)).toMatchObject({
      status: "ready",
      dependsOn: [],
    });
    await expect(service.removeDependency(t5!.id, t3!.id, ctx)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("refuses dependency edits on started tasks", async () => {
    const { byKey } = await approvedProject();
    await service.transition(key(byKey, "T5").id, { to: "in_progress" }, ctx);
    await expect(
      service.addDependency(key(byKey, "T5").id, key(byKey, "T1").id, ctx),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });
});

describe("assignment", () => {
  it("reassigns with an event and rejects disabled agents", async () => {
    const { byKey } = await approvedProject();
    const t5 = key(byKey, "T5");
    const reassigned = await service.assign(t5.id, "software-architect", ctx);
    expect(reassigned.owner?.agentKey).toBe("software-architect");
    expect((await service.listEvents(t5.id)).at(-1)).toMatchObject({
      eventType: "task.assigned",
      payload: { from: "code-reviewer", to: "software-architect" },
    });

    await db
      .update(schema.agents)
      .set({ enabled: false })
      .where(eq(schema.agents.key, "devops-engineer"));
    try {
      await expect(service.assign(t5.id, "devops-engineer", ctx)).rejects.toMatchObject({
        code: "validation_error",
      });
    } finally {
      await db
        .update(schema.agents)
        .set({ enabled: true })
        .where(eq(schema.agents.key, "devops-engineer"));
    }
  });
});

describe("structured handoff", () => {
  it("includes only the requirements, the plan, and direct dependency outputs", async () => {
    const { byKey, projectId, planId, requirementsId, briefId } = await approvedProject();
    const [t1, t2, t3, t4] = ["T1", "T2", "T3", "T4"].map((k) => key(byKey, k));
    await complete(t1!);
    await complete((await service.getTask(t2!.id))!);
    await complete((await service.getTask(t3!.id))!);

    // Artifacts: one from T3 (relevant to T4), one from unrelated T5.
    const [artifactT3] = await db
      .insert(schema.artifacts)
      .values({ projectId, taskId: t3!.id, type: "build", storageUri: "local://x/t3" })
      .returning({ id: schema.artifacts.id });
    const [artifactT5] = await db
      .insert(schema.artifacts)
      .values({
        projectId,
        taskId: key(byKey, "T5").id,
        type: "review",
        storageUri: "local://x/t5",
      })
      .returning({ id: schema.artifacts.id });

    const handoff = await service.buildHandoff(t4!.id, "corr-h");
    expect(handoff).toMatchObject({
      taskId: t4!.id,
      agentKey: "qa-engineer",
      outputSchemaId: "qa-output.v1",
      acceptanceCriteria: ["T4 criterion A", "T4 criterion B"],
      correlationId: "corr-h",
      workspaceId: null,
    });
    const refs = handoff.contextRefs.map((r) => r.idOrPath);
    expect(refs).toEqual([
      requirementsId,
      planId,
      t2!.id,
      "doc:T2-output",
      t3!.id,
      "doc:T3-output",
      artifactT3!.id,
    ]);
    expect(handoff.contextRefs.find((r) => r.idOrPath === t2!.id)?.purpose).toBe(
      "dependency T2 (completed)",
    );
    expect(refs).not.toContain(briefId);
    expect(refs).not.toContain(t1!.id); // transitive dependency, not direct
    expect(refs).not.toContain(artifactT5!.id);
    expect(JSON.stringify(handoff)).not.toContain("SECRET BRIEF CONTENT");

    expect(handoff.permissionScope.allowedTools).not.toContain("workspace.write_file");
    expect(handoff.permissionScope.canModifySource).toBe(false);
    expect(handoff.constraints).toContain("Do not modify application source code.");
    expect(handoff.constraints).toContain("Out of scope: Online payments");
  });

  it("gives the developer source-modification scope", async () => {
    const { byKey } = await approvedProject();
    const handoff = await service.buildHandoff(key(byKey, "T3").id, "c");
    expect(handoff.permissionScope.canModifySource).toBe(true);
    expect(handoff.permissionScope.allowedTools).toContain("workspace.apply_patch");
  });
});
