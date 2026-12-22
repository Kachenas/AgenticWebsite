import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FakeCodingRuntime, FakeProvider, type FakeCodingScript } from "@atlas/agent-runtime";
import { createAgentRegistry, samplePlanOutput } from "@atlas/agents";
import type { PlannedTask, TestPlan } from "@atlas/contracts";
import {
  createProjectRepository,
  listAuditForTarget,
  lockProject,
  schema,
  setProjectTemplate,
  type AtlasDatabase,
} from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import { LocalFileStorage } from "@atlas/storage";
import { LOCAL_WORKSPACE_ENVIRONMENT, TemplateCatalog } from "@atlas/templates";
import { DockerBrowserRunner, LocalDockerWorkspaceProvider, REPO_DIR } from "@atlas/workspace";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { registerAgents } from "../src/agents.js";
import { DeveloperExecutionService } from "../src/developer/service.js";
import { DocumentStore, pendingDocument } from "../src/documents.js";
import { FactoryCommandError, WebsiteFactory } from "../src/factory/service.js";
import { QaService } from "../src/qa/service.js";
import { TaskService } from "../src/tasks/service.js";
import { WorkspaceService } from "../src/workspaces/service.js";

/**
 * Phase 10 end to end (ADR-015): real PostgreSQL, real Docker workspace, the real template catalog,
 * and the fake coding runtime (no model calls).
 */

const user = { type: "user", id: "local-user" } as const;
const ctx = { actor: user, correlationId: "it-factory" };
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
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

let testDb: TestDatabase;
let db: AtlasDatabase;
let scratch: string;
let storage: LocalFileStorage;
let documents: DocumentStore;
let tasks: TaskService;
let provider: LocalDockerWorkspaceProvider;
let workspaces: WorkspaceService;
let factory: WebsiteFactory;
let catalog: TemplateCatalog;
let agentIds: Map<string, string>;
const published: { deliveryId: string; paths: string[] }[] = [];
const developers: DeveloperExecutionService[] = [];

function developer(script: FakeCodingScript): DeveloperExecutionService {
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
      projectBudgetUsd: 20,
    },
    logger: silent,
    factory,
  });
  developers.push(service);
  return service;
}

const planned = (id: string): PlannedTask => ({
  id,
  title: `Build ${id}`,
  description: `Implement ${id}`,
  suggestedRole: "full-stack-developer",
  milestoneId: "M1",
  dependsOn: [],
  acceptanceCriteria: [`${id} works`],
});

/** A project with an approved plan, its tasks, and (optionally) a selected template. */
async function approvedProject(name: string, templateId: string | null) {
  const project = await createProjectRepository(db).create({ name }, ctx);
  const sample = samplePlanOutput();
  const requirements = pendingDocument("requirements", "Requirements", {
    summary: "Site",
    requirements: sample.requirements,
  });
  const plan = pendingDocument("project_plan", "Plan", {
    summary: "s",
    requirementsDocumentId: requirements.id,
    plan: { milestones: sample.plan?.milestones, tasks: [planned("T1")] },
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
    if (templateId) {
      await setProjectTemplate(tx, project.id, {
        templateId,
        templateVersion: catalog.get(templateId)?.manifest.version ?? "",
        rationale: "test",
      });
    }
  });
  const list = await tasks.listTasks(project.id);
  const t1 = list.find((t) => t.planKey === "T1")!;
  return { projectId: project.id, t1 };
}

async function git(workspaceId: string, args: string[]) {
  const result = await provider.execute(workspaceId, {
    argv: ["git", ...args],
    timeoutMs: 20_000,
    maxOutputBytes: 256 * 1024,
  });
  return result.stdout.trim();
}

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

/** The task's latest run error, so a failed assertion explains itself. */
async function runError(taskId: string): Promise<unknown> {
  const rows = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.taskId, taskId));
  return rows.map((r) => r.error);
}

/** Extract a stored package on the host (test only; Atlas itself never extracts archives). */
async function unpack(artifactId: string): Promise<{ dir: string; listing: string[] }> {
  const [row] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.id, artifactId));
  const bytes = await storage.get(row?.storageUri ?? "");
  const dir = await mkdtemp(path.join(scratch, "pkg-"));
  const file = path.join(dir, "package.tar.gz");
  await writeFile(file, bytes);
  const listing = execFileSync("tar", ["-tzf", file]).toString().trim().split("\n");
  execFileSync("tar", ["-xzf", file, "-C", dir]);
  return { dir, listing };
}

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  db = testDb.db;
  scratch = await mkdtemp(path.join(tmpdir(), "atlas-factory-"));
  storage = new LocalFileStorage({ rootDir: path.join(scratch, "storage") });
  documents = new DocumentStore(db, storage);
  tasks = new TaskService(db, documents, registry);
  agentIds = await registerAgents(db, registry);
  provider = new LocalDockerWorkspaceProvider({
    workspaceRoot: await mkdtemp(path.join(scratch, "ws-")),
  });
  workspaces = new WorkspaceService(
    db,
    provider,
    { limits: LIMITS, image: provider.image },
    silent,
  );
  catalog = await TemplateCatalog.load();
  factory = new WebsiteFactory({
    db,
    documents,
    storage,
    workspaces,
    templates: { catalog, environment: LOCAL_WORKSPACE_ENVIRONMENT },
    preview: {
      publish: (deliveryId, files) => {
        published.push({ deliveryId, paths: files.map((f) => f.path).sort() });
        return Promise.resolve(`http://preview.test/${deliveryId}/`);
      },
    },
    logger: silent,
  });
});

afterAll(async () => {
  await Promise.allSettled(developers.map((d) => d.shutdown()));
  await factory.shutdown();
  for (const id of await provider.listManaged().catch(() => [])) {
    const [row] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
    if (row) await provider.destroy(id);
  }
  await testDb.destroy();
  await rm(scratch, { recursive: true, force: true });
});

describe("website factory", () => {
  it("scaffolds the approved template reproducibly, and the generated site passes its checks", async () => {
    const a = await approvedProject("Hotel Luna", "vue-node");
    const b = await approvedProject("Hotel Luna", "vue-node");
    const first = await factory.scaffold(a.projectId, { runChecks: true }, ctx);
    const second = await factory.scaffold(b.projectId, { runChecks: false }, ctx);

    // Same template and parameters → identical tree in two independent repositories.
    expect(first.treeHash).toBe(second.treeHash);
    expect(first).toMatchObject({ templateId: "vue-node", templateVersion: "1.0.0" });
    expect(first.checks?.map((c) => [c.id, c.status])).toEqual([
      ["build", "passed"],
      ["test", "passed"],
    ]);
    // Idempotent: scaffolding again returns the existing record.
    expect((await factory.scaffold(a.projectId, { runChecks: true }, ctx)).commit).toBe(
      first.commit,
    );

    const detail = await factory.projectTemplate(a.projectId);
    expect(detail?.selection?.templateId).toBe("vue-node");
    expect(detail?.template?.selectable).toBe(true);
    const workspaceId = detail?.workspaceId ?? "";
    expect(await git(workspaceId, ["-C", REPO_DIR, "log", "--format=%s"])).toBe(
      "atlas: scaffold vue-node@1.0.0\natlas: initialize workspace",
    );
    const site = JSON.parse(
      await git(workspaceId, ["-C", REPO_DIR, "show", "HEAD:src/content/site.json"]),
    ) as { site: { name: string } };
    expect(site.site.name).toBe("Hotel Luna");
    const audit = await listAuditForTarget(db, { targetType: "workspace", targetId: workspaceId });
    expect(audit.map((e) => e.action)).toContain("template.scaffolded");
  });

  it("concurrent scaffold requests produce one scaffold commit and one audit (Phase 11)", async () => {
    const { projectId } = await approvedProject("Twice", "vue-marketing");
    const results = await Promise.all([
      factory.scaffold(projectId, { runChecks: false }, ctx),
      factory.scaffold(projectId, { runChecks: false }, ctx),
      factory.scaffold(projectId, { runChecks: false }, ctx),
    ]);
    expect(new Set(results.map((r) => r.commit)).size).toBe(1);
    const workspaceId = (await factory.projectTemplate(projectId))?.workspaceId ?? "";
    expect(await git(workspaceId, ["-C", REPO_DIR, "rev-list", "--count", "HEAD"])).toBe("2");
    const audit = await listAuditForTarget(db, { targetType: "workspace", targetId: workspaceId });
    expect(audit.filter((a) => a.action === "template.scaffolded")).toHaveLength(1);
  });

  it("refuses to scaffold a project without a selected template", async () => {
    const { projectId } = await approvedProject("No template", null);
    await expect(factory.scaffold(projectId, { runChecks: false }, ctx)).rejects.toMatchObject({
      code: "no_template",
    });
    await expect(factory.scaffold(projectId, { runChecks: false }, ctx)).rejects.toBeInstanceOf(
      FactoryCommandError,
    );
  });

  it("builds task branches from the scaffold and delivers a classified, checked package", async () => {
    const { projectId, t1 } = await approvedProject("Studio Mar", "vue-marketing");
    const service = developer(async ({ call }) => {
      const read = JSON.parse(
        (await call("workspace.read_file", { path: "src/content/site.json" })).text,
      ) as {
        content: string;
      };
      const content = JSON.parse(read.content) as { hero: { heading: string } };
      content.hero.heading = "Seaside design studio";
      await call("workspace.write_file", {
        path: "src/content/site.json",
        content: `${JSON.stringify(content, null, 2)}\n`,
      });
      const app = JSON.parse((await call("workspace.read_file", { path: "src/App.js" })).text) as {
        content: string;
      };
      await call("workspace.write_file", {
        path: "src/App.js",
        content: `${app.content}// customised\n`,
      });
      await call("workspace.write_file", { path: "docs/notes.md", content: "Notes\n" });
      return devOutput(["src/content/site.json", "src/App.js", "docs/notes.md"]);
    });
    await service.start(t1.id, ctx);
    await service.idle();
    expect((await tasks.getTask(t1.id))?.status, JSON.stringify(await runError(t1.id))).toBe(
      "in_review",
    );

    const template = await factory.projectTemplate(projectId);
    const workspaceId = template?.workspaceId ?? "";
    // The task branch starts from the scaffold commit on main.
    expect(await git(workspaceId, ["-C", REPO_DIR, "merge-base", "main", "atlas/task-t1"])).toBe(
      template?.scaffold?.commit,
    );

    const started = await factory.createDelivery(projectId, { taskId: t1.id }, ctx);
    expect(started.status).toBe("building");
    await expect(factory.createDelivery(projectId, {}, ctx)).rejects.toMatchObject({
      code: "conflict",
    });
    await factory.idle();

    const delivery = await factory.getDelivery(started.id);
    expect(delivery).toMatchObject({
      status: "ready",
      checksPassed: true,
      branch: "atlas/task-t1",
    });
    const report = delivery?.report;
    expect(report?.template?.files).toMatchObject({
      modifiedBase: ["src/App.js"],
      removedBase: [],
      customized: ["src/content/site.json"],
      added: ["docs/notes.md"],
    });
    expect(report?.checks.map((c) => c.status)).toEqual(["passed", "passed"]);
    expect(report?.knownLimitations.join("\n")).toMatch(/No QA report exists for this task/);
    expect(report?.knownLimitations.join("\n")).toMatch(/1 base template file\(s\) were changed/);
    expect(report?.preview.instructions.length).toBeGreaterThan(0);
    expect(delivery?.previewUrl).toBe(`http://preview.test/${started.id}/`);
    const preview = published.find((p) => p.deliveryId === started.id);
    expect(preview?.paths).toEqual(
      expect.arrayContaining([
        "index.html",
        "assets/main.js",
        "assets/vendor/vue.runtime.esm-browser.prod.js",
      ]),
    );

    // The package holds the source, documents, the report, and the README.
    const { dir, listing } = await unpack(delivery?.packageArtifactId ?? "");
    const prefix = `delivery-studio-mar-${String(delivery?.head).slice(0, 7)}`;
    expect(listing).toEqual(
      expect.arrayContaining([
        `${prefix}/README.md`,
        `${prefix}/delivery.json`,
        `${prefix}/source.tar.gz`,
        `${prefix}/docs/requirements-v1.json`,
        `${prefix}/docs/project-plan-v1.json`,
      ]),
    );
    expect(listing.some((p) => p.includes("/docs/implementation-report-v"))).toBe(true);
    const readme = await readFile(path.join(dir, prefix, "README.md"), "utf8");
    expect(readme).toMatch(/## Known limitations/);
    const source = execFileSync("tar", [
      "-tzf",
      path.join(dir, prefix, "source.tar.gz"),
    ]).toString();
    expect(source).toContain("src/App.js");
    expect(source).toContain(".atlas/template.lock.json");
    expect(source).not.toContain("dist/");
  });

  it("records failing baseline checks instead of hiding them", async () => {
    const { projectId, t1 } = await approvedProject("Broken", "vue-marketing");
    const service = developer(async ({ call }) => {
      // Navigation pointing at a section that does not exist fails the build's content check.
      const read = JSON.parse(
        (await call("workspace.read_file", { path: "src/content/site.json" })).text,
      ) as {
        content: string;
      };
      const content = JSON.parse(read.content) as {
        navigation: { label: string; target: string }[];
      };
      content.navigation.push({ label: "Pricing", target: "pricing" });
      await call("workspace.write_file", {
        path: "src/content/site.json",
        content: JSON.stringify(content),
      });
      return devOutput(["src/content/site.json"]);
    });
    await service.start(t1.id, ctx);
    await service.idle();
    const started = await factory.createDelivery(projectId, { taskId: t1.id }, ctx);
    await factory.idle();
    const delivery = await factory.getDelivery(started.id);
    expect(delivery).toMatchObject({ status: "ready", checksPassed: false, previewUrl: null });
    const build = delivery?.report?.checks.find((c) => c.id === "build");
    expect(build).toMatchObject({ status: "failed", exitCode: 1 });
    expect(build?.outputExcerpt).toMatch(/"pricing" is not a section id/);
    expect(delivery?.report?.knownLimitations.join("\n")).toMatch(/"Build the site" failed/);

    // Delivering main: only the scaffold, with the limitation stated.
    const main = await factory.createDelivery(projectId, {}, ctx);
    await factory.idle();
    const mainDetail = await factory.getDelivery(main.id);
    expect(mainDetail).toMatchObject({ status: "ready", branch: "main", checksPassed: true });
    expect(mainDetail?.report?.template?.files.customized).toEqual([]);
    expect(mainDetail?.report?.knownLimitations.join("\n")).toMatch(/delivers main/);
  });

  it("QA previews a scaffolded site with the template's own server and submits its form", async () => {
    const { projectId, t1 } = await approvedProject("Form Site", "vue-node");
    const dev = developer(async ({ call }) => {
      const read = JSON.parse(
        (await call("workspace.read_file", { path: "src/content/site.json" })).text,
      ) as { content: string };
      const content = JSON.parse(read.content) as { hero: { heading: string } };
      content.hero.heading = "Book a table at Form Site";
      await call("workspace.write_file", {
        path: "src/content/site.json",
        content: `${JSON.stringify(content, null, 2)}\n`,
      });
      return devOutput(["src/content/site.json"]);
    });
    await dev.start(t1.id, ctx);
    await dev.idle();
    expect((await tasks.getTask(t1.id))?.status, JSON.stringify(await runError(t1.id))).toBe(
      "in_review",
    );

    const plan: TestPlan = {
      summary: "Home page and contact form",
      cases: [
        {
          key: "TC1",
          title: "Visitor sends an inquiry",
          criterion: "T1 works",
          viewport: "desktop",
          steps: [
            { action: "goto", path: "/" },
            {
              action: "expectText",
              target: { role: "heading", name: "Book a table at Form Site" },
              text: "Book a table",
            },
            { action: "fill", target: { label: "Name" }, value: "Ana" },
            { action: "fill", target: { label: "Email" }, value: "ana@example.com" },
            { action: "fill", target: { label: "Message" }, value: "Table for two" },
            { action: "click", target: { role: "button", name: "Send" } },
            { action: "expectVisible", target: { text: "Thank you — we will reply soon." } },
            { action: "expectNoConsoleErrors" },
            { action: "expectNoFailedRequests" },
          ],
          severityIfFails: "major",
        },
      ],
      limitations: [],
    };
    const qa = new QaService({
      db,
      documents,
      storage,
      tasks,
      registry,
      workspaces,
      developer: dev,
      browser: new DockerBrowserRunner(),
      provider: new FakeProvider([], { fallback: { output: plan } }),
      agentId: agentIds.get("qa-engineer") ?? "",
      config: {
        model: "claude-opus-5-5",
        effort: "medium",
        maxOutputTokens: 8_000,
        projectBudgetUsd: 20,
        runTimeoutMs: 300_000,
        stepTimeoutMs: 5_000,
        caseTimeoutMs: 60_000,
        maxQaRuns: 2,
        maxFixAttempts: 1,
        scratchRoot: path.join(scratch, "qa"),
      },
      logger: silent,
      factory,
    });
    try {
      const run = await qa.start(t1.id, { autoFix: false, replan: false }, ctx);
      await qa.idle();
      const [row] = await db
        .select()
        .from(schema.agentRuns)
        .where(eq(schema.agentRuns.id, run.agentRunId));
      // The template's preview (`npm run preview` on 4173) was used, not the static default.
      expect(row?.input).toMatchObject({
        preview: { kind: "script", script: "preview", port: 4173 },
      });
      expect(row, JSON.stringify(row?.error)).toMatchObject({
        status: "completed",
        outcome: "qa_passed",
      });
      expect((await tasks.getTask(t1.id))?.status).toBe("completed");
    } finally {
      await qa.shutdown();
    }

    // The delivery now carries QA evidence for the delivered commit.
    const started = await factory.createDelivery(projectId, { taskId: t1.id }, ctx);
    await factory.idle();
    const delivery = await factory.getDelivery(started.id);
    expect(delivery?.report?.qa).toMatchObject({ passed: true, openDefects: 0 });
    expect(delivery?.report?.qa.acceptance).toEqual([{ criterion: "T1 works", result: "pass" }]);
    expect(delivery?.report?.knownLimitations.join("\n")).not.toMatch(/QA ran on commit/);
  }, 240_000);

  it("blocks a task that commits a secret and refuses to deliver it (Phase 11)", async () => {
    const { projectId, t1 } = await approvedProject("Leaky", "vue-marketing");
    // Assembled at runtime so the test file itself contains no credential.
    const leaked = `AKIA${"Q".repeat(16)}`;
    const service = developer(async ({ call }) => {
      await call("workspace.write_file", {
        path: "src/config.js",
        content: `export const storage = { accessKeyId: "${leaked}" };\n`,
      });
      return devOutput(["src/config.js"]);
    });
    await service.start(t1.id, ctx);
    await service.idle();
    const task = await tasks.getTask(t1.id);
    expect(task?.status).toBe("blocked");
    const events = await tasks.listEvents(t1.id);
    const reason = JSON.stringify(events.at(-1)?.payload);
    expect(reason).toContain("src/config.js:1 aws-access-key-id");
    expect(reason).not.toContain(leaked);

    const started = await factory.createDelivery(projectId, { taskId: t1.id }, ctx);
    await factory.idle();
    const delivery = await factory.getDelivery(started.id);
    expect(delivery).toMatchObject({ status: "failed", packageArtifactId: null });
    expect(delivery?.error?.code).toBe("secrets_detected");
    expect(delivery?.error?.message).toContain("src/config.js:1 (aws-access-key-id)");
    expect(delivery?.error?.message).not.toContain(leaked);
  });

  it("fails deliveries left building by a stopped process", async () => {
    const { projectId } = await approvedProject("Restarted", "vue-marketing");
    await factory.scaffold(projectId, { runChecks: false }, ctx);
    const workspace = await factory.projectTemplate(projectId);
    const [row] = await db
      .insert(schema.deliveries)
      .values({
        projectId,
        workspaceId: workspace?.workspaceId ?? "",
        branch: "main",
        createdByType: "user",
        createdById: "u",
        instanceId: "gone-instance",
      })
      .returning();
    expect(await factory.recover(["live-instance"])).toEqual([row?.id]);
    expect((await factory.getDelivery(row?.id ?? ""))?.error?.code).toBe("interrupted");
  });
});
