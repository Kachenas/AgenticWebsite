import { createHash, randomUUID } from "node:crypto";

import {
  qaReportSchema,
  templateLockSchema,
  type CheckResult,
  type Delivery,
  type DeliveryDetail,
  type DeliveryReport,
  type PreviewSpec,
  type ProjectTemplate,
  type ScaffoldRecord,
  type TemplateLock,
  type TemplateManifest,
  type TemplateSummary,
} from "@atlas/contracts";
import {
  PG_ERROR_CODES,
  claimDelivery,
  finishDelivery,
  getDelivery,
  getDocument,
  getPgErrorDetails,
  getProjectTemplate,
  getTask,
  getWorkspace,
  getLiveWorkspace,
  insertArtifacts,
  insertDelivery,
  listBuildingDeliveries,
  listDefects,
  listDeliveries,
  listDocuments,
  lockProject,
  recordAudit,
  setWorkspaceScaffold,
  type Actor,
  type AtlasDatabase,
  type DeliveryRow,
  type DocumentRow,
  type WorkspaceRow,
} from "@atlas/database";
import { INSTANCE_ID, withSpan } from "@atlas/observability";
import type { ObjectStorage } from "@atlas/storage";
import {
  LOCK_PATH,
  classifyFiles,
  createTarGz,
  parseLsTree,
  renderScaffold,
  type CatalogEntry,
  type FileClassification,
  type TarEntry,
} from "@atlas/templates";
import {
  REPO_DIR,
  WORKTREES_DIR,
  commitWorktree,
  ensureRepository,
  scanForSecrets,
  taskBranchName,
  type WorkspaceProvider,
} from "@atlas/workspace";
import { sql } from "drizzle-orm";

import type { Logger } from "../agent-step.js";
import type { ExecutionDispatcher } from "../execution.js";
import { pendingDocument, type DocumentStore } from "../documents.js";
import type { WorkspaceService } from "../workspaces/service.js";
import type { TemplateSource } from "./source.js";

/**
 * Website factory (Phase 10, ADR-015): reproducible template scaffolds, baseline checks, and
 * delivery packages. Everything that touches project files runs inside the workspace container;
 * the host only receives a git archive (stored, never extracted) and text files it reads through
 * the workspace's file operations.
 */

export class FactoryCommandError extends Error {
  override readonly name = "FactoryCommandError";
  constructor(
    readonly code: "not_found" | "conflict" | "no_template" | "workspace_unavailable",
    message: string,
  ) {
    super(message);
  }
}

/** Publishes a built site for local preview and returns its URL (optional, ADR-015). */
export interface PreviewPublisher {
  publish(deliveryId: string, files: { path: string; content: Buffer }[]): Promise<string>;
}

export interface FactoryContext {
  actor: Actor;
  correlationId: string;
}

export interface WebsiteFactoryDeps {
  db: AtlasDatabase;
  documents: DocumentStore;
  storage: ObjectStorage;
  workspaces: WorkspaceService;
  templates: TemplateSource;
  preview?: PreviewPublisher;
  logger: Logger;
  /** Queue for remote execution (ADR-017); builds run in this process when absent. */
  dispatcher?: ExecutionDispatcher;
}

const GIT_TIMEOUT_MS = 60_000;
const EXCERPT_CHARS = 2_000;
const MAX_ARCHIVE_BYTES = 3 * 1024 * 1024;
const MAX_PREVIEW_FILES = 500;
const SYSTEM: Actor = { type: "system", id: "website-factory" };

/** Inline script that writes a fresh scaffold: never overwrites, never leaves the repository. */
const WRITE_SCAFFOLD = `
const fs = require("node:fs"); const path = require("node:path");
const root = process.argv[1];
const files = JSON.parse(fs.readFileSync(0, "utf8"));
for (const f of files) {
  const target = path.resolve(root, f.path);
  if (!target.startsWith(root + "/") || f.path.split("/").includes("..") || f.path.startsWith(".git/")) {
    process.stderr.write("invalid path " + f.path); process.exit(3);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.from(f.content, "base64"), { flag: "wx", mode: 0o644 });
}
`;

function excerpt(text: string): string {
  return text.length <= EXCERPT_CHARS ? text : `…${text.slice(-EXCERPT_CHARS)}`;
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "site"
  );
}

export function toDeliveryDto(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    workspaceId: row.workspaceId,
    branch: row.branch,
    head: row.head,
    templateId: row.templateId,
    status: row.status,
    checksPassed: row.checksPassed,
    packageArtifactId: row.packageArtifactId,
    reportDocumentId: row.reportDocumentId,
    previewUrl: row.previewUrl,
    error: row.error ?? null,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

class BuildFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class WebsiteFactory {
  private readonly inFlight = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  private shuttingDown = false;

  constructor(private readonly deps: WebsiteFactoryDeps) {}

  // ---------------------------------------------------------------- catalog

  templates(): TemplateSummary[] {
    const { catalog, environment } = this.deps.templates;
    return catalog.summaries(environment);
  }

  template(id: string): TemplateSummary | null {
    const { catalog, environment } = this.deps.templates;
    return catalog.summary(id, environment);
  }

  async projectTemplate(projectId: string): Promise<ProjectTemplate | null> {
    const { db } = this.deps;
    const project = await getProjectTemplate(db, projectId);
    if (!project) return null;
    const workspace = await getLiveWorkspace(db, projectId);
    return {
      projectId,
      selection:
        project.templateId && project.templateVersion && project.templateSelectedAt
          ? {
              templateId: project.templateId,
              templateVersion: project.templateVersion,
              rationale: project.templateRationale ?? "",
              selectedAt: project.templateSelectedAt.toISOString(),
            }
          : null,
      template: project.templateId ? this.template(project.templateId) : null,
      workspaceId: workspace?.id ?? null,
      scaffold: workspace?.scaffold ?? null,
    };
  }

  /** The template's preview for QA runs of a scaffolded project, if any. */
  async previewSpecFor(projectId: string): Promise<PreviewSpec | null> {
    const workspace = await getLiveWorkspace(this.deps.db, projectId);
    if (!workspace?.scaffold) return null;
    return this.deps.templates.catalog.get(workspace.scaffold.templateId)?.manifest.preview ?? null;
  }

  /** Developer context for a scaffolded project: the template and where customizations go. */
  async developerContext(projectId: string): Promise<{ title: string; text: string } | null> {
    const workspace = await getLiveWorkspace(this.deps.db, projectId);
    const entry = workspace?.scaffold
      ? this.deps.templates.catalog.get(workspace.scaffold.templateId)
      : null;
    if (!entry) return null;
    const { manifest } = entry;
    return {
      title: `Website template ${manifest.id}@${manifest.version}`,
      text: [
        `${manifest.name}: ${manifest.description}`,
        `Project-specific files: ${manifest.customization.paths.join(", ")}. Other files are base template code; change them only when a requirement needs it (changes are reported as divergence).`,
        manifest.customization.guide,
        `Baseline checks: ${manifest.checks.map((c) => `${c.argv.join(" ")} (${c.title})`).join("; ")}. Packages cannot be installed.`,
      ].join("\n"),
    };
  }

  // ---------------------------------------------------------------- scaffolds

  /**
   * Scaffold the project's approved template into its repository (idempotent): one commit on
   * `main` with the template's files and `.atlas/template.lock.json`.
   */
  async scaffold(
    projectId: string,
    options: { runChecks: boolean },
    ctx: FactoryContext,
  ): Promise<ScaffoldRecord> {
    return withSpan(
      "factory.scaffold",
      { attributes: { "atlas.project_id": projectId } },
      async () => {
        const entry = await this.selectedEntry(projectId);
        const workspace = await this.workspace(projectId, ctx);
        let record = await this.scaffoldInto(workspace, entry, projectId, ctx);
        if (options.runChecks && record.checks === null) {
          const checks = await this.withDetachedWorktree(
            workspace.id,
            record.commit,
            "scaffold-check",
            (root) => this.runChecks(workspace, root, entry.manifest),
          );
          record = { ...record, checks };
          await setWorkspaceScaffold(this.deps.db, workspace.id, record);
        }
        return record;
      },
    );
  }

  /**
   * Before development starts: scaffold when the project has a template and its repository has
   * none yet. Returns null when there is no template (development starts from an empty repo).
   */
  async ensureScaffold(
    projectId: string,
    workspace: WorkspaceRow,
    ctx: FactoryContext,
  ): Promise<ScaffoldRecord | null> {
    if (workspace.scaffold) return workspace.scaffold;
    const project = await getProjectTemplate(this.deps.db, projectId);
    if (!project?.templateId) return null;
    const entry = await this.selectedEntry(projectId);
    return this.scaffoldInto(workspace, entry, projectId, ctx);
  }

  private async selectedEntry(projectId: string): Promise<CatalogEntry> {
    const project = await getProjectTemplate(this.deps.db, projectId);
    if (!project) throw new FactoryCommandError("not_found", "Project not found");
    if (!project.templateId) {
      throw new FactoryCommandError(
        "no_template",
        "The project has no selected template; it is chosen with the approved plan",
      );
    }
    const { catalog, environment } = this.deps.templates;
    const entry = catalog.get(project.templateId);
    if (!entry) {
      throw new FactoryCommandError(
        "conflict",
        `Template ${project.templateId} is not in the catalog`,
      );
    }
    if (entry.manifest.version !== project.templateVersion) {
      throw new FactoryCommandError(
        "conflict",
        `The plan selected ${entry.manifest.id}@${String(project.templateVersion)}, but the catalog has version ${entry.manifest.version}`,
      );
    }
    const availability = catalog.availability(entry.manifest.id, environment);
    if (!availability.available) {
      throw new FactoryCommandError(
        "conflict",
        `Template ${entry.manifest.id} cannot be built here: ${availability.reasons.join("; ")}`,
      );
    }
    return entry;
  }

  private async workspace(projectId: string, ctx: FactoryContext): Promise<WorkspaceRow> {
    try {
      return await this.deps.workspaces.ensureForProject(projectId, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The workspace is unavailable";
      throw new FactoryCommandError("workspace_unavailable", message);
    }
  }

  private async scaffoldInto(
    workspace: WorkspaceRow,
    entry: CatalogEntry,
    projectId: string,
    ctx: FactoryContext,
  ): Promise<ScaffoldRecord> {
    const { db } = this.deps;
    const provider = this.deps.workspaces.provider;
    // Serialise scaffolds of one workspace across requests and processes.
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`scaffold:${workspace.id}`}, 0))`,
      );
      const current = await getWorkspace(tx, workspace.id);
      if (current?.scaffold) return current.scaffold;
      const project = await getProjectTemplate(tx, projectId);

      const base = await ensureRepository(provider, workspace.id);
      const count = await this.git(provider, workspace.id, [
        "-C",
        REPO_DIR,
        "rev-list",
        "--count",
        "HEAD",
      ]);
      const status = await this.git(provider, workspace.id, [
        "-C",
        REPO_DIR,
        "status",
        "--porcelain",
      ]);
      const branch = await this.git(provider, workspace.id, [
        "-C",
        REPO_DIR,
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      if (count !== "1" || status !== "" || branch !== "main") {
        throw new FactoryCommandError(
          "conflict",
          "The repository already has work on main; a template is only scaffolded into a new repository",
        );
      }

      const rendered = renderScaffold(entry, { projectName: project?.name ?? "Website" });
      const payload = JSON.stringify(
        rendered.files.map((f) => ({ path: f.path, content: f.content.toString("base64") })),
      );
      const written = await provider.execute(workspace.id, {
        argv: ["node", "-e", WRITE_SCAFFOLD, REPO_DIR],
        cwd: REPO_DIR,
        stdin: payload,
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 8 * 1024,
      });
      if (written.exitCode !== 0) {
        throw new FactoryCommandError(
          "workspace_unavailable",
          `Writing the scaffold failed: ${written.stderr.trim().slice(0, 300)}`,
        );
      }
      const commit = await commitWorktree(
        provider,
        workspace.id,
        { root: REPO_DIR, baseCommit: base },
        `atlas: scaffold ${rendered.templateId}@${rendered.templateVersion}`,
      );
      const head = commit.head;
      const treeHash = await this.git(provider, workspace.id, [
        "-C",
        REPO_DIR,
        "rev-parse",
        `${head}^{tree}`,
      ]);
      const record: ScaffoldRecord = {
        templateId: rendered.templateId,
        templateVersion: rendered.templateVersion,
        contentHash: rendered.contentHash,
        commit: head,
        treeHash,
        fileCount: rendered.files.length,
        scaffoldedAt: new Date().toISOString(),
        checks: null,
      };
      await setWorkspaceScaffold(tx, workspace.id, record);
      await recordAudit(tx, {
        projectId,
        actor: ctx.actor,
        action: "template.scaffolded",
        targetType: "workspace",
        targetId: workspace.id,
        metadata: {
          templateId: record.templateId,
          templateVersion: record.templateVersion,
          contentHash: record.contentHash,
          commit: record.commit,
          treeHash: record.treeHash,
          fileCount: record.fileCount,
        },
        correlationId: ctx.correlationId,
      });
      this.deps.logger.info(
        { projectId, workspaceId: workspace.id, templateId: record.templateId, commit: head },
        "template scaffolded",
      );
      return record;
    });
  }

  // ---------------------------------------------------------------- checks

  private async runChecks(
    workspace: WorkspaceRow,
    root: string,
    manifest: TemplateManifest,
  ): Promise<CheckResult[]> {
    const session = this.deps.workspaces.session(workspace, root);
    const { environment } = this.deps.templates;
    const results: CheckResult[] = [];
    for (const check of manifest.checks) {
      const base = { id: check.id, title: check.title };
      const missing = check.requires.filter((tool) => !environment.toolchains.includes(tool));
      if (missing.length > 0) {
        results.push({
          ...base,
          status: "not_run",
          exitCode: null,
          durationMs: 0,
          outputExcerpt: "",
          reason: `The workspace image does not provide ${missing.join(", ")}`,
        });
        continue;
      }
      const outcome = await session.runAgentCommand(check.argv, {
        ...(check.cwd ? { cwd: check.cwd } : {}),
        timeoutSeconds: check.timeoutSeconds,
      });
      if (!("result" in outcome)) {
        results.push({
          ...base,
          status: "not_run",
          exitCode: null,
          durationMs: 0,
          outputExcerpt: "",
          reason: `Refused by the command policy: ${outcome.decision.reason}`,
        });
        continue;
      }
      const { result } = outcome;
      results.push({
        ...base,
        status: result.exitCode === 0 ? "passed" : "failed",
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        outputExcerpt: excerpt(
          `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim(),
        ),
        reason: result.timedOut ? "Timed out" : null,
      });
    }
    return results;
  }

  // ---------------------------------------------------------------- deliveries

  async listDeliveries(projectId: string): Promise<Delivery[]> {
    return (await listDeliveries(this.deps.db, projectId)).map(toDeliveryDto);
  }

  async getDelivery(id: string): Promise<DeliveryDetail | null> {
    const row = await getDelivery(this.deps.db, id);
    if (!row) return null;
    let report: DeliveryReport | null = null;
    if (row.reportDocumentId) {
      const doc = await getDocument(this.deps.db, row.reportDocumentId);
      if (doc) report = (await this.deps.documents.readJson(doc)) as DeliveryReport;
    }
    return { ...toDeliveryDto(row), report };
  }

  /** Start building a delivery package for `main` or a task's branch (runs in the background). */
  async createDelivery(
    projectId: string,
    input: { taskId?: string | undefined },
    ctx: FactoryContext,
  ): Promise<Delivery> {
    if (this.shuttingDown) throw new FactoryCommandError("conflict", "Atlas is shutting down");
    const { db } = this.deps;
    let branch = "main";
    if (input.taskId) {
      const task = await getTask(db, input.taskId);
      if (task?.projectId !== projectId)
        throw new FactoryCommandError("not_found", "Task not found");
      branch = taskBranchName(task.planKey ?? task.id.slice(0, 8));
    }
    const workspace = await getLiveWorkspace(db, projectId);
    if (!workspace) {
      throw new FactoryCommandError(
        "conflict",
        "The project has no workspace yet; scaffold it or run a developer task first",
      );
    }
    const project = await getProjectTemplate(db, projectId);
    let row: DeliveryRow;
    try {
      row = await db.transaction(async (tx) => {
        await lockProject(tx, projectId);
        const inserted = await insertDelivery(tx, {
          projectId,
          taskId: input.taskId ?? null,
          workspaceId: workspace.id,
          branch,
          templateId: workspace.scaffold?.templateId ?? project?.templateId ?? null,
          createdByType: ctx.actor.type,
          createdById: ctx.actor.id,
          instanceId: INSTANCE_ID,
        });
        await recordAudit(tx, {
          projectId,
          actor: ctx.actor,
          action: "delivery.requested",
          targetType: "delivery",
          targetId: inserted.id,
          metadata: { branch, taskId: input.taskId ?? null },
          correlationId: ctx.correlationId,
        });
        return inserted;
      });
    } catch (error) {
      if (getPgErrorDetails(error)?.code === PG_ERROR_CODES.uniqueViolation) {
        throw new FactoryCommandError(
          "conflict",
          "A delivery is already being built for this project",
        );
      }
      throw error;
    }

    if (this.deps.dispatcher) {
      try {
        await this.deps.dispatcher.dispatch({
          kind: "delivery_build",
          id: row.id,
          correlationId: ctx.correlationId,
        });
      } catch (error) {
        this.deps.logger.error({ err: error, deliveryId: row.id }, "delivery could not be queued");
        await finishDelivery(this.deps.db, row.id, {
          status: "failed",
          error: { code: "dispatch_failed", message: "The build could not be queued for a worker" },
        });
        throw new FactoryCommandError("conflict", "The delivery could not be queued; try again");
      }
      return toDeliveryDto(row);
    }
    void this.launch(row, ctx);
    return toDeliveryDto(row);
  }

  /**
   * Build a queued delivery in this process (a worker, ADR-017). Duplicate deliveries of the
   * job, and deliveries already finished or taken by another worker, are no-ops.
   */
  async buildQueued(
    deliveryId: string,
    correlationId: string,
    instanceId: string = INSTANCE_ID,
  ): Promise<boolean> {
    const row = await getDelivery(this.deps.db, deliveryId);
    if (row?.status !== "building" || this.inFlight.has(deliveryId)) return false;
    if (!(await claimDelivery(this.deps.db, deliveryId, row.instanceId, instanceId))) return false;
    const done = this.launch(
      { ...row, instanceId },
      { actor: { type: row.createdByType, id: row.createdById }, correlationId },
    );
    await done;
    return true;
  }

  private launch(row: DeliveryRow, ctx: FactoryContext): Promise<void> {
    const controller = new AbortController();
    const done = withSpan(
      "factory.delivery",
      { attributes: { "atlas.project_id": row.projectId, "atlas.delivery_id": row.id } },
      () => this.build(row, ctx, controller.signal),
    )
      .catch((error: unknown) => {
        this.deps.logger.error({ err: error, deliveryId: row.id }, "delivery build crashed");
      })
      .finally(() => this.inFlight.delete(row.id));
    this.inFlight.set(row.id, { controller, done });
    return done;
  }

  private async build(row: DeliveryRow, ctx: FactoryContext, signal: AbortSignal): Promise<void> {
    const { db, logger } = this.deps;
    const stopped = () => signal.aborted;
    try {
      const workspace = await this.workspace(row.projectId, ctx);
      const provider = this.deps.workspaces.provider;
      const git = (args: string[]) => this.git(provider, workspace.id, args);

      const exists = await provider.execute(workspace.id, {
        argv: [
          "git",
          "-C",
          REPO_DIR,
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/${row.branch}^{commit}`,
        ],
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 4 * 1024,
      });
      if (exists.exitCode !== 0)
        throw new BuildFailure("no_branch", `Branch ${row.branch} does not exist`);
      const head = exists.stdout.trim();
      const tree = parseLsTree(
        await git(["-C", REPO_DIR, "ls-tree", "-r", "-z", "--full-tree", head]),
      );

      // Template lock from the scaffold commit Atlas wrote (not from the branch, which agents edit).
      const scaffold = workspace.scaffold;
      const entry = scaffold ? this.deps.templates.catalog.get(scaffold.templateId) : null;
      let lock: TemplateLock | null = null;
      let files: FileClassification | null = null;
      if (scaffold) {
        const treeHash = await git(["-C", REPO_DIR, "rev-parse", `${scaffold.commit}^{tree}`]);
        if (treeHash !== scaffold.treeHash) {
          throw new BuildFailure(
            "scaffold_mismatch",
            "The scaffold commit does not match its record",
          );
        }
        lock = templateLockSchema.parse(
          JSON.parse(await git(["-C", REPO_DIR, "show", `${scaffold.commit}:${LOCK_PATH}`])),
        );
        files = classifyFiles(lock, tree);
      }
      if (stopped()) throw new BuildFailure("interrupted", "Atlas stopped during the build");

      // Baseline checks and the built site, in a throwaway worktree at the delivered commit.
      const { checks, site } = await this.withDetachedWorktree(
        workspace.id,
        head,
        `delivery-${row.id.slice(0, 8)}`,
        async (root) => {
          const results = entry ? await this.runChecks(workspace, root, entry.manifest) : [];
          const built =
            entry?.manifest.buildOutput && results.every((c) => c.status !== "failed")
              ? await this.readBuiltSite(workspace, root, entry.manifest.buildOutput)
              : null;
          return { checks: results, site: built };
        },
      );
      if (stopped()) throw new BuildFailure("interrupted", "Atlas stopped during the build");

      // Secrets must not leave the workspace (Phase 11): refuse to package them.
      const secrets = await scanForSecrets(provider, workspace.id, REPO_DIR, head);
      if (secrets.length > 0) {
        throw new BuildFailure(
          "secrets_detected",
          `Possible secrets in the delivered source; remove them first: ${secrets
            .slice(0, 10)
            .map((f) => `${f.path}:${String(f.line)} (${f.rule})`)
            .join(", ")}${secrets.length > 10 ? ", …" : ""}`,
        );
      }
      const archive = await this.sourceArchive(provider, workspace.id, head, row.id);
      const project = await getProjectTemplate(db, row.projectId);
      const projectName = project?.name ?? "Website";
      const docs = await this.packageDocuments(row);
      const qa = await this.qaEvidence(row);

      let previewUrl: string | null = null;
      if (this.deps.preview && site && site.files.length > 0) {
        previewUrl = await this.deps.preview.publish(row.id, site.files);
      }

      const limitations = this.limitations({
        row,
        head,
        entry,
        checks,
        files,
        qa,
        site,
        docsMissing: docs.missing,
      });
      const prefix = `delivery-${slug(projectName)}-${head.slice(0, 7)}`;
      const contents = [
        "README.md",
        "delivery.json",
        "source.tar.gz",
        ...docs.entries.map((d) => d.path),
        ...(qa.reportJson ? ["qa/qa-report.json"] : []),
      ];
      const report: DeliveryReport = {
        deliveryId: row.id,
        project: { id: row.projectId, name: projectName },
        generatedAt: new Date().toISOString(),
        source: {
          branch: row.branch,
          head,
          taskId: row.taskId,
          fileCount: tree.size,
          archiveBytes: archive.length,
          archiveSha256: createHash("sha256").update(archive).digest("hex"),
        },
        template:
          scaffold && files
            ? {
                id: scaffold.templateId,
                version: scaffold.templateVersion,
                contentHash: scaffold.contentHash,
                files,
              }
            : null,
        checks,
        qa: qa.summary,
        documents: docs.entries.map((d) => ({
          id: d.id,
          type: d.type,
          title: d.title,
          path: d.path,
        })),
        preview: {
          instructions: entry?.manifest.previewInstructions ?? [],
          localUrl: previewUrl,
        },
        knownLimitations: limitations,
        packageContents: contents,
      };

      const entries: TarEntry[] = [
        { path: `${prefix}/README.md`, content: renderReadme(report) },
        { path: `${prefix}/delivery.json`, content: `${JSON.stringify(report, null, 2)}\n` },
        { path: `${prefix}/source.tar.gz`, content: archive },
        ...docs.entries.map((d) => ({ path: `${prefix}/${d.path}`, content: d.content })),
        ...(qa.reportJson ? [{ path: `${prefix}/qa/qa-report.json`, content: qa.reportJson }] : []),
      ];
      const packageBytes = createTarGz(entries);
      const stored = await this.deps.storage.put(
        `projects/${row.projectId}/deliveries/${row.id}/${prefix}.tar.gz`,
        packageBytes,
      );
      const reportDoc = pendingDocument(
        "delivery_report",
        `Delivery ${row.branch}@${head.slice(0, 7)}`,
        report,
      );
      const storedDocs = await this.deps.documents.store(row.projectId, [reportDoc]);
      const checksPassed = checks.length > 0 ? checks.every((c) => c.status === "passed") : null;
      await db.transaction(async (tx) => {
        await lockProject(tx, row.projectId);
        await this.deps.documents.insert(tx, row.projectId, storedDocs, null, SYSTEM);
        const [artifact] = await insertArtifacts(tx, [
          {
            projectId: row.projectId,
            taskId: row.taskId,
            type: "delivery_package",
            storageUri: stored.uri,
            metadata: {
              name: `${prefix}.tar.gz`,
              contentType: "application/gzip",
              sizeBytes: stored.sizeBytes,
              sha256: stored.sha256,
              deliveryId: row.id,
            },
          },
        ]);
        const finished = await finishDelivery(tx, row.id, {
          status: "ready",
          head,
          checksPassed,
          packageArtifactId: artifact?.id ?? null,
          reportDocumentId: reportDoc.id,
          previewUrl,
        });
        if (!finished)
          throw new BuildFailure("interrupted", "The delivery was closed during the build");
        await recordAudit(tx, {
          projectId: row.projectId,
          actor: SYSTEM,
          action: "delivery.ready",
          targetType: "delivery",
          targetId: row.id,
          metadata: { head, checksPassed, packageSha256: stored.sha256, bytes: stored.sizeBytes },
          correlationId: ctx.correlationId,
        });
      });
      logger.info({ deliveryId: row.id, head, checksPassed }, "delivery package ready");
    } catch (error) {
      const failure =
        error instanceof BuildFailure || error instanceof FactoryCommandError
          ? { code: error.code, message: error.message }
          : { code: "build_failed", message: "The delivery could not be built" };
      if (!(error instanceof BuildFailure)) {
        logger.error({ err: error, deliveryId: row.id }, "delivery build failed");
      }
      await finishDelivery(db, row.id, { status: "failed", error: failure });
    }
  }

  private async readBuiltSite(
    workspace: WorkspaceRow,
    root: string,
    output: string,
  ): Promise<{ files: { path: string; content: Buffer }[]; skipped: number } | null> {
    const session = this.deps.workspaces.session(workspace, root);
    const listing = await session
      .listFiles(output, { maxEntries: MAX_PREVIEW_FILES, maxDepth: 8 })
      .catch(() => null);
    if (!listing) return null;
    const files: { path: string; content: Buffer }[] = [];
    let skipped = listing.truncated ? 1 : 0;
    for (const item of listing.entries) {
      if (item.type !== "file" || item.skipped) {
        if (item.type !== "directory") skipped++;
        continue;
      }
      const read = await session.readFile(item.path).catch(() => null);
      if (!read || read.binary || read.truncated) {
        skipped++;
        continue;
      }
      const relative = item.path.startsWith(`${output}/`)
        ? item.path.slice(output.length + 1)
        : item.path;
      files.push({ path: relative, content: Buffer.from(read.content) });
    }
    return { files, skipped };
  }

  private async sourceArchive(
    provider: WorkspaceProvider,
    workspaceId: string,
    head: string,
    deliveryId: string,
  ): Promise<Buffer> {
    const file = `/tmp/atlas-delivery-${deliveryId}.tar.gz`;
    await this.git(provider, workspaceId, [
      "-C",
      REPO_DIR,
      "archive",
      "--format=tar.gz",
      "-o",
      file,
      head,
    ]);
    try {
      const encoded = await provider.execute(workspaceId, {
        argv: ["base64", "-w", "0", file],
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: Math.ceil((MAX_ARCHIVE_BYTES * 4) / 3) + 1024,
      });
      if (encoded.exitCode !== 0)
        throw new BuildFailure("archive_failed", "The source archive could not be read");
      if (encoded.stdoutTruncated) {
        throw new BuildFailure(
          "too_large",
          `The source archive exceeds ${String(MAX_ARCHIVE_BYTES / 1024 / 1024)} MB`,
        );
      }
      return Buffer.from(encoded.stdout.trim(), "base64");
    } finally {
      await provider
        .execute(workspaceId, { argv: ["rm", "-f", file], timeoutMs: 10_000, maxOutputBytes: 1024 })
        .catch(() => undefined);
    }
  }

  /** Latest requirements and plan, plus the delivered task's latest implementation report. */
  private async packageDocuments(row: DeliveryRow) {
    const { db, documents } = this.deps;
    const all = await listDocuments(db, row.projectId);
    const latest = (type: string) => all.find((d) => d.type === type) ?? null;
    const picked: DocumentRow[] = [];
    const missing: string[] = [];
    for (const type of ["requirements", "project_plan"]) {
      const doc = latest(type);
      if (doc) picked.push(doc);
      else missing.push(type);
    }
    if (row.taskId) {
      for (const doc of all.filter((d) => d.type === "implementation_report")) {
        const content = (await documents.readJson(doc)) as { taskId?: unknown };
        if (content.taskId === row.taskId) {
          picked.push(doc);
          break;
        }
      }
    }
    const entries = [];
    for (const doc of picked) {
      entries.push({
        id: doc.id,
        type: doc.type,
        title: doc.title,
        path: `docs/${doc.type.replaceAll("_", "-")}-v${String(doc.version)}.json`,
        content: await this.deps.storage.get(doc.storageUri),
      });
    }
    return { entries, missing };
  }

  private async qaEvidence(row: DeliveryRow) {
    const empty = {
      summary: {
        reportDocumentId: null,
        passed: null,
        acceptance: [],
        openDefects: 0,
      } as DeliveryReport["qa"],
      reportJson: null as Buffer | null,
      head: null as string | null,
      limitations: [] as string[],
    };
    if (!row.taskId) return empty;
    const { db, documents } = this.deps;
    const openDefects = (
      await listDefects(db, { sourceTaskId: row.taskId, statuses: ["open", "escalated"] })
    ).length;
    for (const doc of await listDocuments(db, row.projectId, "qa_report")) {
      const parsed = qaReportSchema.safeParse(await documents.readJson(doc));
      if (!parsed.success || parsed.data.taskId !== row.taskId) continue;
      return {
        summary: {
          reportDocumentId: doc.id,
          passed: parsed.data.passed,
          acceptance: parsed.data.acceptanceResults.map((a) => ({
            criterion: a.criterion,
            result: a.result,
          })),
          openDefects,
        },
        reportJson: Buffer.from(`${JSON.stringify(parsed.data, null, 2)}\n`),
        head: parsed.data.head,
        limitations: parsed.data.limitations,
      };
    }
    return { ...empty, summary: { ...empty.summary, openDefects } };
  }

  private limitations(input: {
    row: DeliveryRow;
    head: string;
    entry: CatalogEntry | null;
    checks: CheckResult[];
    files: FileClassification | null;
    qa: Awaited<ReturnType<WebsiteFactory["qaEvidence"]>>;
    site: { files: unknown[]; skipped: number } | null;
    docsMissing: string[];
  }): string[] {
    const { row, head, entry, checks, files, qa, site } = input;
    const out: string[] = [];
    if (!entry)
      out.push("The project was not built from a template, so no baseline checks are defined.");
    for (const check of checks) {
      if (check.status === "failed")
        out.push(`Baseline check "${check.title}" failed (exit ${String(check.exitCode)}).`);
      if (check.status === "not_run")
        out.push(`Baseline check "${check.title}" was not run: ${check.reason ?? "unknown"}.`);
    }
    if (files && (files.modifiedBase.length > 0 || files.removedBase.length > 0)) {
      const changed = [...files.modifiedBase, ...files.removedBase];
      out.push(
        `${String(changed.length)} base template file(s) were changed or removed: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ", …" : ""}.`,
      );
    }
    if (!row.taskId) {
      out.push(
        "This package delivers main. Task branches are not merged into main (merging requires approval), and main has no QA evidence of its own.",
      );
    } else if (!qa.summary.reportDocumentId) {
      out.push(
        "No QA report exists for this task; the delivered branch has not been independently verified.",
      );
    } else {
      if (!qa.summary.passed) out.push("The latest QA run did not pass.");
      if (qa.head && qa.head !== head) {
        out.push(
          `QA ran on commit ${qa.head.slice(0, 7)}, not the delivered commit ${head.slice(0, 7)}.`,
        );
      }
      const notRun = qa.summary.acceptance.filter((a) => a.result === "not_run").length;
      if (notRun > 0)
        out.push(`${String(notRun)} acceptance criterion/criteria were not verified by QA.`);
      out.push(...qa.limitations.map((l) => `QA: ${l}`));
    }
    if (qa.summary.openDefects > 0)
      out.push(`${String(qa.summary.openDefects)} defect(s) are open or escalated.`);
    if (site && site.skipped > 0)
      out.push(`${String(site.skipped)} built file(s) were left out of the local preview.`);
    for (const type of input.docsMissing)
      out.push(`No ${type.replaceAll("_", " ")} document is included.`);
    out.push(...(entry?.manifest.knownLimitations ?? []));
    return out;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Fail deliveries left building by a previous process (after a restart). */
  async recover(liveInstances: Iterable<string> = [INSTANCE_ID]): Promise<string[]> {
    const live = new Set(liveInstances);
    const failed: string[] = [];
    for (const row of await listBuildingDeliveries(this.deps.db)) {
      if (this.inFlight.has(row.id) || (row.instanceId && live.has(row.instanceId))) continue;
      const done = await finishDelivery(this.deps.db, row.id, {
        status: "failed",
        error: { code: "interrupted", message: "Atlas stopped while the delivery was being built" },
      });
      if (done) failed.push(row.id);
    }
    return failed;
  }

  activeBuilds(): number {
    return this.inFlight.size;
  }

  /** Wait for in-flight builds (tests). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()].map((f) => f.done));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const flight of this.inFlight.values()) flight.controller.abort();
    await this.idle();
  }

  // ---------------------------------------------------------------- git helpers

  private async git(
    provider: WorkspaceProvider,
    workspaceId: string,
    args: string[],
  ): Promise<string> {
    const result = await provider.execute(workspaceId, {
      argv: ["git", ...args],
      cwd: provider.containerRoot,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: 4 * 1024 * 1024,
    });
    if (result.exitCode !== 0) {
      const sub = args.find((a) => !a.startsWith("-") && !a.startsWith("/")) ?? "";
      throw new BuildFailure(
        "git_failed",
        `git ${sub} failed: ${result.stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}`,
      );
    }
    return result.stdout.trim();
  }

  /** Run `fn` in a detached worktree at `commit`, removed afterwards. */
  private async withDetachedWorktree<T>(
    workspaceId: string,
    commit: string,
    name: string,
    fn: (root: string) => Promise<T>,
  ): Promise<T> {
    if (!/^[a-z0-9-]{1,48}$/.test(name)) throw new Error("invalid worktree name");
    const provider = this.deps.workspaces.provider;
    const root = `${WORKTREES_DIR}/atlas-${name}-${randomUUID().slice(0, 8)}`;
    await this.git(provider, workspaceId, ["-C", REPO_DIR, "worktree", "prune"]);
    await this.git(provider, workspaceId, [
      "-C",
      REPO_DIR,
      "worktree",
      "add",
      "--detach",
      "--quiet",
      root,
      commit,
    ]);
    try {
      return await fn(root);
    } finally {
      await this.git(provider, workspaceId, [
        "-C",
        REPO_DIR,
        "worktree",
        "remove",
        "--force",
        root,
      ]).catch((error: unknown) => {
        this.deps.logger.warn({ err: error, workspaceId, root }, "could not remove worktree");
      });
    }
  }
}

/** Human-readable README for the package. Report values are data, so Markdown is escaped. */
export function renderReadme(report: DeliveryReport): string {
  const md = (text: string) => text.replace(/([\\`*_[\]<>|#])/g, "\\$1");
  const lines = [
    `# Delivery: ${md(report.project.name)}`,
    "",
    `Branch \`${report.source.branch}\` at commit \`${report.source.head}\`, generated ${report.generatedAt}.`,
    "",
    "## Contents",
    "",
    ...report.packageContents.map((item) => `- \`${item}\``),
    "",
    "`source.tar.gz` is a `git archive` of the delivered commit.",
    "",
  ];
  if (report.template) {
    const f = report.template.files;
    lines.push(
      "## Template",
      "",
      `${md(report.template.id)}@${md(report.template.version)}: ${String(f.base)} base files, ${String(f.modifiedBase.length)} modified, ${String(f.removedBase.length)} removed; ${String(f.customized.length)} customized and ${String(f.added.length)} added project files.`,
      "",
    );
  }
  lines.push("## Baseline checks", "");
  if (report.checks.length === 0) lines.push("None defined.");
  for (const check of report.checks) {
    lines.push(
      `- ${check.status.toUpperCase()}: ${md(check.title)}${check.reason ? ` (${md(check.reason)})` : ""}`,
    );
  }
  lines.push("", "## QA", "");
  if (!report.qa.reportDocumentId) lines.push("No QA report.");
  else {
    lines.push(
      `Latest QA run: ${report.qa.passed ? "passed" : "did not pass"}; open defects: ${String(report.qa.openDefects)}.`,
      "",
    );
    for (const a of report.qa.acceptance)
      lines.push(`- ${a.result.toUpperCase()}: ${md(a.criterion)}`);
  }
  lines.push("", "## Preview", "");
  for (const step of report.preview.instructions) lines.push(`- ${md(step)}`);
  if (report.preview.localUrl) lines.push(`- Local preview: ${report.preview.localUrl}`);
  lines.push("", "## Known limitations", "");
  if (report.knownLimitations.length === 0) lines.push("None recorded.");
  for (const item of report.knownLimitations) lines.push(`- ${md(item)}`);
  return `${lines.join("\n")}\n`;
}
