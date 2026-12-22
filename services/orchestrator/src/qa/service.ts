import { readFile, rm } from "node:fs/promises";
import path from "node:path";

import {
  PRICING_VERSION,
  ProviderError,
  estimateCostUsd,
  type Effort,
  type ModelProvider,
} from "@atlas/agent-runtime";
import {
  runQaPlanner,
  type AgentRegistry,
  type ContextExcerpt,
  type ModelCallRecord,
} from "@atlas/agents";
import {
  TERMINAL_AGENT_STATUSES,
  VIEWPORTS,
  qaRunInputSchema,
  testPlanSchema,
  type AcceptanceResult,
  type AgentRunError,
  type Artifact,
  type Defect,
  type DefectSeverity,
  type Locator,
  type PreviewSpec,
  type QaExecution,
  type QaLoop,
  type QaReport,
  type QaRunInput,
  type StartQaInput,
  type TaskStatus,
  type TestCase,
  type TestCaseResult,
  type TestPlan,
  type TestStep,
} from "@atlas/contracts";
import {
  PG_ERROR_CODES,
  agentIdsByKey,
  createAgentRun,
  getActiveQaLoop,
  claimQueuedRun,
  getAgentRun,
  requestRunCancel,
  getArtifact,
  getDefect,
  getLiveWorkspace,
  getPgErrorDetails,
  getQaLoop,
  getTask,
  getTasksByIds,
  insertArtifacts,
  insertDefect,
  insertQaLoop,
  insertTasks,
  listArtifacts,
  listDefects,
  listQaLoops,
  recordAudit,
  recordModelUsage,
  recordTaskEvents,
  schema,
  transitionAgentRun,
  updateDefect,
  updateQaLoop,
  type Actor,
  type AgentRunRow,
  type ArtifactRow,
  type AtlasDatabase,
  type DefectRow,
  type QaLoopRow,
  type TaskEventInput,
  type TaskRecord,
} from "@atlas/database";
import {
  ATTR,
  COMPONENTS,
  INSTANCE_ID,
  activeTraceIds,
  atlasMetrics,
  withSpan,
} from "@atlas/observability";
import type { ObjectStorage } from "@atlas/storage";
import {
  WorkspaceError,
  ensureTaskWorktree,
  startPreview,
  stopPreview,
  taskBranchName,
  type BrowserRunInput,
  type BrowserRunOutput,
  type TaskWorktree,
} from "@atlas/workspace";
import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import { z } from "zod";

import type { Logger } from "../agent-step.js";
import { budgetExceededMessage, projectBudget } from "../budget.js";
import type { DeveloperExecutionService } from "../developer/service.js";
import { observeRun } from "../observe.js";
import { pendingDocument, type DocumentStore } from "../documents.js";
import type { TaskService } from "../tasks/service.js";
import type { ExecutionDispatcher } from "../execution.js";
import type { WebsiteFactory } from "../factory/service.js";
import type { WorkspaceService } from "../workspaces/service.js";

export const QA_KEY = "qa-engineer" as const;
const DEVELOPER_KEY = "full-stack-developer";
const ACTIVE = ["queued", "starting", "planning", "testing", "reviewing"] as const;
const SEVERITY_PRIORITY: Record<DefectSeverity, number> = { critical: 0, major: 1, minor: 2 };
const qaPlanDocumentSchema = z.object({ taskId: z.string(), plan: testPlanSchema });

export class QaCommandError extends Error {
  override readonly name = "QaCommandError";
  constructor(
    readonly code: "not_found" | "conflict" | "budget_exceeded",
    message: string,
  ) {
    super(message);
  }
}

/** Runs a test plan in an isolated browser (the Docker runner in production). */
export interface BrowserRunner {
  run(input: BrowserRunInput): Promise<BrowserRunOutput>;
}

export interface QaConfig {
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  projectBudgetUsd: number;
  /** Upper bound on one QA run (planning, preview, and browser). */
  runTimeoutMs: number;
  stepTimeoutMs: number;
  caseTimeoutMs: number;
  /** Feedback-loop limits (ADR-010). */
  maxQaRuns: number;
  maxFixAttempts: number;
  /** Host directory for browser output before it is stored as artifacts. */
  scratchRoot: string;
}

export interface QaServiceDeps {
  db: AtlasDatabase;
  documents: DocumentStore;
  storage: ObjectStorage;
  tasks: TaskService;
  registry: AgentRegistry;
  workspaces: WorkspaceService;
  developer: DeveloperExecutionService;
  browser: BrowserRunner;
  provider: ModelProvider;
  agentId: string;
  config: QaConfig;
  logger: Logger;
  /** Website factory (ADR-015): the template's preview is the default for scaffolded projects. */
  factory?: Pick<WebsiteFactory, "previewSpecFor">;
  /** Queue for remote execution (ADR-017); runs execute in this process when absent. */
  dispatcher?: ExecutionDispatcher;
  /**
   * Whether this process advances QA loops (default true). Workers set false: in queue mode only
   * the API decides loop steps, from persisted state (`watchLoops`).
   */
  advanceLoops?: boolean;
}

interface InFlight {
  controller: AbortController;
  reason: "cancelled" | "shutdown" | null;
  promise: Promise<void>;
}

class RunFailure extends Error {
  constructor(readonly error: AgentRunError) {
    super(error.message);
  }
}

// ------------------------------------------------------------------ pure helpers

function describeTarget(t: Locator): string {
  if (t.role) return `the ${t.role}${t.name ? ` "${t.name}"` : ""}`;
  if (t.text !== undefined) return `the text "${t.text}"`;
  if (t.label !== undefined) return `the field labelled "${t.label}"`;
  if (t.placeholder !== undefined) return `the field with placeholder "${t.placeholder}"`;
  if (t.testId !== undefined) return `the element with test id "${t.testId}"`;
  return `the element "${t.css ?? ""}"`;
}

/** Human-readable step, used for reproduction steps and expectations. */
export function describeStep(step: TestStep): string {
  switch (step.action) {
    case "goto":
      return `Open ${step.path}`;
    case "click":
      return `Click ${describeTarget(step.target)}`;
    case "fill":
      return `Fill ${describeTarget(step.target)} with "${step.value}"`;
    case "press":
      return `Press ${step.key} in ${describeTarget(step.target)}`;
    case "select":
      return `Select "${step.value}" in ${describeTarget(step.target)}`;
    case "expectVisible":
      return `${describeTarget(step.target)} is visible`;
    case "expectHidden":
      return `${describeTarget(step.target)} is hidden`;
    case "expectText":
      return `${describeTarget(step.target)} contains "${step.text}"`;
    case "expectTitle":
      return `The page title contains "${step.text}"`;
    case "expectUrl":
      return `The page is ${step.path}`;
    case "expectNoConsoleErrors":
      return "The browser console shows no errors";
    case "expectNoFailedRequests":
      return "No request fails";
    case "screenshot":
      return `Take a screenshot "${step.name}"`;
  }
}

/** Criterion of the defect task for a test case; completing it needs this exact text. */
export function defectCriterion(testCase: Pick<TestCase, "key" | "title">): string {
  return `QA test case ${testCase.key} passes: ${testCase.title}`;
}

/** Derive each criterion's result from browser outcomes (never from the agent). */
export function evaluateCriteria(
  criteria: readonly string[],
  plan: TestPlan,
  results: ReadonlyMap<string, TestCaseResult>,
  evidence: (key: string) => string,
): AcceptanceResult[] {
  return criteria.map((criterion) => {
    const cases = plan.cases.filter((c) => c.criterion === criterion);
    if (cases.length === 0) {
      return {
        criterion,
        result: "not_run",
        evidence: "No test case in the plan covers this criterion",
      };
    }
    const outcomes = cases.map((c) => ({ c, r: results.get(c.key) }));
    const failed = outcomes.find((o) => o.r?.status === "failed");
    if (failed) {
      const step = failed.r?.failedStep ?? 0;
      return {
        criterion,
        result: "fail",
        evidence:
          `${failed.c.key} failed at step ${String(step + 1)}: ${failed.r?.error ?? "unknown error"}; ${evidence(failed.c.key)}`.slice(
            0,
            4_000,
          ),
      };
    }
    const notRun = outcomes.find((o) => o.r?.status !== "passed");
    if (notRun) {
      return {
        criterion,
        result: "not_run",
        evidence: `${notRun.c.key} could not run: ${notRun.r?.error ?? "no result"}`.slice(
          0,
          4_000,
        ),
      };
    }
    return {
      criterion,
      result: "pass",
      evidence: outcomes
        .map(
          (o) =>
            `${o.c.key} passed (${String(o.c.steps.length)} steps, ${o.c.viewport}); ${evidence(o.c.key)}`,
        )
        .join("; ")
        .slice(0, 4_000),
    };
  });
}

function reproduction(
  testCase: TestCase,
  result: TestCaseResult,
): { steps: string[]; expected: string; actual: string } {
  const [width, height] = VIEWPORTS[testCase.viewport];
  const failedAt = result.failedStep ?? testCase.steps.length - 1;
  const steps = [
    `Use a ${testCase.viewport} viewport (${String(width)}×${String(height)})`,
    ...testCase.steps.slice(0, failedAt + 1).map(describeStep),
  ];
  const failedStep = testCase.steps[failedAt];
  return {
    steps,
    expected: failedStep ? describeStep(failedStep) : testCase.title,
    actual: result.error ?? "The step failed",
  };
}

function contentTypeFor(name: string): string {
  return name.endsWith(".png")
    ? "image/png"
    : name.endsWith(".zip")
      ? "application/zip"
      : "application/octet-stream";
}

export function toDefectDto(row: DefectRow): Defect {
  const evidence = row.evidence as Defect["evidence"];
  return {
    id: row.id,
    projectId: row.projectId,
    sourceTaskId: row.sourceTaskId,
    defectTaskId: row.defectTaskId,
    foundByRunId: row.foundByRunId,
    lastCheckedRunId: row.lastCheckedRunId,
    testCaseKey: row.testCaseKey,
    criterion: row.criterion,
    severity: row.severity,
    title: row.title,
    reproductionSteps: row.reproductionSteps,
    expected: row.expected,
    actual: row.actual,
    evidence,
    status: row.status,
    fixAttempts: row.fixAttempts,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toQaLoopDto(row: QaLoopRow): QaLoop {
  return {
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    status: row.status,
    qaRuns: row.qaRuns,
    maxQaRuns: row.maxQaRuns,
    maxFixAttempts: row.maxFixAttempts,
    escalationReason: row.escalationReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

export function toArtifactDto(row: ArtifactRow): Artifact {
  const meta = row.metadata;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    type: row.type,
    name: str(meta["name"]) ?? row.id,
    contentType: str(meta["contentType"]) ?? "application/octet-stream",
    sizeBytes: typeof meta["sizeBytes"] === "number" ? meta["sizeBytes"] : 0,
    agentRunId: str(meta["agentRunId"]),
    testCaseKey: str(meta["testCaseKey"]),
    createdAt: row.createdAt.toISOString(),
  };
}

// ------------------------------------------------------------------ service

/**
 * Independent QA and the bounded defect feedback loop (Phase 6, ADR-010).
 *
 * A QA run previews the task branch inside the workspace, asks the QA agent for a declarative
 * test plan (or reuses the last one), executes it in an isolated browser, stores screenshots and
 * traces as artifacts, derives each criterion's pass/fail/not_run from the browser results, and
 * opens, re-opens, or verifies defects. A task completes only on QA evidence.
 *
 * The optional loop (QA → fix defects → re-verify) is a reconciliation over persisted state:
 * `advance` looks at tasks, defects, and runs and takes the next step, bounded by QA-run and
 * fix-attempt limits and the project budget. Anything it cannot handle escalates to a human.
 */
export class QaService {
  private readonly inFlight = new Map<string, InFlight>();
  private readonly loopChains = new Map<string, Promise<void>>();
  /** Developer-finished notifications still being handled (so `idle` waits for them). */
  private readonly notifications = new Set<Promise<void>>();
  private readonly actor: Actor = { type: "agent", id: QA_KEY };
  private readonly loopActor: Actor = { type: "system", id: "qa-loop" };

  constructor(private readonly deps: QaServiceDeps) {
    deps.developer.onRunFinished((event) => {
      const handled = this.onDeveloperFinished(event.taskId).finally(() => {
        this.notifications.delete(handled);
      });
      this.notifications.add(handled);
    });
  }

  // ---------------------------------------------------------------- commands

  async start(
    taskId: string,
    input: StartQaInput,
    ctx: { actor: Actor; correlationId: string },
  ): Promise<QaExecution> {
    const { db, config } = this.deps;
    const task = await getTask(db, taskId);
    if (!task) throw new QaCommandError("not_found", "Task not found");
    if (task.kind !== "work") {
      throw new QaCommandError(
        "conflict",
        "QA verifies work tasks; defect fixes are verified through their parent task",
      );
    }
    if (task.status !== "in_review") {
      throw new QaCommandError(
        "conflict",
        `Only tasks in review can be verified (task is ${task.status})`,
      );
    }
    if (await getActiveQaLoop(db, taskId)) {
      throw new QaCommandError("conflict", "A QA loop is already active for this task");
    }
    await this.assertBudget(task.projectId);

    let loopId: string | null = null;
    if (input.autoFix) {
      try {
        const loop = await insertQaLoop(db, {
          projectId: task.projectId,
          taskId,
          maxQaRuns: config.maxQaRuns,
          maxFixAttempts: config.maxFixAttempts,
          correlationId: ctx.correlationId,
        });
        loopId = loop.id;
      } catch (error) {
        if (getPgErrorDetails(error)?.code === PG_ERROR_CODES.uniqueViolation) {
          throw new QaCommandError("conflict", "A QA loop is already active for this task");
        }
        throw error;
      }
      await recordAudit(db, {
        projectId: task.projectId,
        actor: ctx.actor,
        action: "qa_loop.started",
        targetType: "task",
        targetId: taskId,
        metadata: {
          qaLoopId: loopId,
          maxQaRuns: config.maxQaRuns,
          maxFixAttempts: config.maxFixAttempts,
        },
        correlationId: ctx.correlationId,
      });
    }
    try {
      const execution = await this.launch(
        task,
        { replan: input.replan, preview: input.preview ?? null, loopId },
        ctx.correlationId,
      );
      // Who started agent work is audited (Phase 11 review).
      await recordAudit(db, {
        projectId: task.projectId,
        actor: ctx.actor,
        action: "agent_run.started",
        targetType: "agent_run",
        targetId: execution.agentRunId,
        metadata: { agentKey: QA_KEY, taskId, autoFix: input.autoFix },
        correlationId: ctx.correlationId,
      });
      return execution;
    } catch (error) {
      if (loopId)
        await this.escalate(loopId, error instanceof Error ? error.message : "QA could not start");
      throw error;
    }
  }

  async cancelRun(runId: string, ctx?: { actor: Actor; correlationId: string }): Promise<void> {
    const known = await getAgentRun(this.deps.db, runId);
    if (ctx && known) {
      await recordAudit(this.deps.db, {
        projectId: known.projectId,
        actor: ctx.actor,
        action: "agent_run.cancel_requested",
        targetType: "agent_run",
        targetId: runId,
        metadata: { agentKey: QA_KEY, status: known.status },
        correlationId: ctx.correlationId,
      });
    }
    const entry = this.inFlight.get(runId);
    if (entry) {
      entry.reason = "cancelled";
      entry.controller.abort();
      await entry.promise;
      return;
    }
    const run = await getAgentRun(this.deps.db, runId);
    if (!run) throw new QaCommandError("not_found", "Agent run not found");
    if ((TERMINAL_AGENT_STATUSES as readonly string[]).includes(run.status)) return;
    if (this.deps.dispatcher && run.status !== "queued" && run.instanceId !== INSTANCE_ID) {
      await requestRunCancel(this.deps.db, runId);
      return;
    }
    await transitionAgentRun(this.deps.db, runId, [run.status], "cancelled", {
      endedAt: new Date(),
      error: {
        failureClass: "cancelled",
        code: "cancelled",
        message: "Cancelled by a user",
        retryable: true,
      },
    });
  }

  async cancelLoop(loopId: string, ctx: { actor: Actor; correlationId: string }): Promise<QaLoop> {
    const loop = await getQaLoop(this.deps.db, loopId);
    if (!loop) throw new QaCommandError("not_found", "QA loop not found");
    const updated = await updateQaLoop(this.deps.db, loopId, ["active"], {
      status: "cancelled",
      endedAt: new Date(),
    });
    if (updated) {
      await recordAudit(this.deps.db, {
        projectId: loop.projectId,
        actor: ctx.actor,
        action: "qa_loop.cancelled",
        targetType: "task",
        targetId: loop.taskId,
        metadata: { qaLoopId: loopId },
        correlationId: ctx.correlationId,
      });
    }
    return toQaLoopDto(updated ?? loop);
  }

  // ---------------------------------------------------------------- queries

  async listDefects(filter: {
    sourceTaskId?: string;
    projectId?: string;
    status?: Defect["status"];
  }): Promise<Defect[]> {
    const rows = await listDefects(this.deps.db, {
      ...(filter.sourceTaskId ? { sourceTaskId: filter.sourceTaskId } : {}),
      ...(filter.projectId ? { projectId: filter.projectId } : {}),
      ...(filter.status ? { statuses: [filter.status] } : {}),
    });
    return rows.map(toDefectDto);
  }

  async getDefect(id: string): Promise<Defect | null> {
    const row = await getDefect(this.deps.db, id);
    return row ? toDefectDto(row) : null;
  }

  async listLoops(taskId: string): Promise<QaLoop[]> {
    return (await listQaLoops(this.deps.db, { taskId })).map(toQaLoopDto);
  }

  async getLoop(id: string): Promise<QaLoop | null> {
    const row = await getQaLoop(this.deps.db, id);
    return row ? toQaLoopDto(row) : null;
  }

  async listArtifacts(filter: { projectId?: string; taskId?: string }): Promise<Artifact[]> {
    return (await listArtifacts(this.deps.db, filter)).map(toArtifactDto);
  }

  async getArtifact(
    id: string,
  ): Promise<{ artifact: Artifact; content: () => Promise<Buffer> } | null> {
    const row = await getArtifact(this.deps.db, id);
    if (!row) return null;
    return { artifact: toArtifactDto(row), content: () => this.deps.storage.get(row.storageUri) };
  }

  // ---------------------------------------------------------------- lifecycle

  /** Wait until no QA run, developer run, or loop step is in progress (tests and shutdown). */
  /** Number of QA runs executing in this process. */
  activeRuns(): number {
    return this.inFlight.size;
  }

  async idle(): Promise<void> {
    for (;;) {
      await Promise.allSettled([...this.inFlight.values()].map((e) => e.promise));
      await Promise.allSettled([...this.loopChains.values()]);
      await this.deps.developer.idle();
      await Promise.allSettled([...this.notifications]);
      if (
        this.inFlight.size === 0 &&
        this.loopChains.size === 0 &&
        this.notifications.size === 0 &&
        this.deps.developer.activeRuns() === 0
      )
        return;
    }
  }

  async shutdown(): Promise<void> {
    for (const entry of this.inFlight.values()) {
      entry.reason = "shutdown";
      entry.controller.abort();
    }
    await Promise.allSettled([...this.inFlight.values()].map((e) => e.promise));
  }

  /**
   * After a restart (interrupted runs already failed, interrupted developer tasks blocked):
   * advance every active loop, which resumes it where safe or escalates it explicitly.
   */
  async recover(): Promise<string[]> {
    const loops = await listQaLoops(this.deps.db, { statuses: ["active"] });
    for (const loop of loops) this.schedule(loop.id);
    return loops.map((l) => l.id);
  }

  // ---------------------------------------------------------------- loop

  private schedule(loopId: string): void {
    if (this.deps.advanceLoops === false) return;
    const previous = this.loopChains.get(loopId) ?? Promise.resolve();
    const next = previous
      .then(() => this.advance(loopId))
      .catch((error: unknown) => {
        this.deps.logger.error({ err: error, qaLoopId: loopId }, "qa loop step failed");
        return this.escalate(loopId, "The QA loop failed unexpectedly; see server logs");
      })
      .finally(() => {
        if (this.loopChains.get(loopId) === next) this.loopChains.delete(loopId);
      });
    this.loopChains.set(loopId, next);
  }

  private async onDeveloperFinished(taskId: string): Promise<void> {
    const task = await getTask(this.deps.db, taskId).catch(() => null);
    if (task?.kind !== "defect" || !task.parentTaskId) return;
    const loop = await getActiveQaLoop(this.deps.db, task.parentTaskId).catch(() => null);
    if (loop) this.schedule(loop.id);
  }

  /** Take the next step of a loop, decided from persisted state only. */
  private async advance(loopId: string): Promise<void> {
    const { db } = this.deps;
    const loop = await getQaLoop(db, loopId);
    if (loop?.status !== "active") return;
    const task = await getTask(db, loop.taskId);
    if (!task) return this.escalate(loopId, "The task no longer exists");
    if (task.status === "completed") return this.finishLoop(loop, "passed");
    if (task.status !== "in_review")
      return this.escalate(loopId, `The task is ${task.status}, not in review`);

    const defects = await listDefects(db, { sourceTaskId: task.id });
    const defectTaskIds = defects.map((d) => d.defectTaskId);
    const [active] = await db
      .select({ id: schema.agentRuns.id })
      .from(schema.agentRuns)
      .where(
        and(
          inArray(schema.agentRuns.taskId, [task.id, ...defectTaskIds]),
          notInArray(schema.agentRuns.status, [...TERMINAL_AGENT_STATUSES]),
        ),
      )
      .limit(1);
    if (active) return; // a run is in progress; its completion advances the loop again

    const escalated = defects.find((d) => d.status === "escalated");
    if (escalated) {
      return this.escalate(
        loopId,
        `Defect ${escalated.testCaseKey} still fails after ${String(escalated.fixAttempts)} fix attempt(s)`,
      );
    }
    const open = defects.filter((d) => d.status === "open");
    const openTasks = await getTasksByIds(
      db,
      open.map((d) => d.defectTaskId),
    );
    const stuck = openTasks.find(
      (t) => t.status === "blocked" || t.status === "failed" || t.status === "cancelled",
    );
    if (stuck)
      return this.escalate(
        loopId,
        `Fix ${stuck.planKey ?? stuck.id} is ${stuck.status}; a human must decide`,
      );

    const ready = openTasks
      .filter((t) => t.status === "ready")
      .sort((a, b) => a.priority - b.priority);
    const ctx = {
      actor: this.loopActor,
      correlationId: loop.correlationId ?? `qa-loop:${loop.id}`,
    };
    const [next] = ready;
    if (next) {
      try {
        await this.deps.developer.start(next.id, ctx);
      } catch (error) {
        return this.escalate(
          loopId,
          `Could not start the fix of ${next.planKey ?? next.id}: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
      return;
    }

    // Nothing left to fix, yet the task is not complete: re-running the same plan would only
    // repeat the result (uncovered criteria, a browser error, a failed run). A human decides.
    if (open.length === 0 && loop.qaRuns > 0) {
      const [last] = await db
        .select({ status: schema.agentRuns.status, error: schema.agentRuns.error })
        .from(schema.agentRuns)
        .where(
          and(
            eq(schema.agentRuns.taskId, task.id),
            eq(schema.agentRuns.agentId, this.deps.agentId),
          ),
        )
        .orderBy(desc(schema.agentRuns.createdAt))
        .limit(1);
      return this.escalate(
        loopId,
        last?.status === "failed" || last?.status === "cancelled"
          ? `The last QA run ${last.status}: ${last.error?.message ?? "no details"}`
          : "QA did not pass but found no defects to fix (criteria not covered or not runnable)",
      );
    }
    if (loop.qaRuns >= loop.maxQaRuns) {
      return this.escalate(loopId, `QA run limit reached (${String(loop.maxQaRuns)})`);
    }
    try {
      await this.assertBudget(task.projectId);
      await this.launch(task, { replan: false, preview: null, loopId }, ctx.correlationId);
    } catch (error) {
      return this.escalate(
        loopId,
        `Could not start QA: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  private async finishLoop(loop: QaLoopRow, status: "passed"): Promise<void> {
    const updated = await updateQaLoop(this.deps.db, loop.id, ["active"], {
      status,
      endedAt: new Date(),
    });
    if (!updated) return;
    await recordAudit(this.deps.db, {
      projectId: loop.projectId,
      actor: this.loopActor,
      action: "qa_loop.passed",
      targetType: "task",
      targetId: loop.taskId,
      metadata: { qaLoopId: loop.id, qaRuns: loop.qaRuns },
      correlationId: loop.correlationId,
    });
  }

  private async escalate(loopId: string, reason: string): Promise<void> {
    const { db, logger } = this.deps;
    const loop = await updateQaLoop(db, loopId, ["active"], {
      status: "escalated",
      escalationReason: reason.slice(0, 1_000),
      endedAt: new Date(),
    });
    if (!loop) return;
    await recordTaskEvents(db, [
      {
        projectId: loop.projectId,
        taskId: loop.taskId,
        eventType: "task.escalated",
        payload: { qaLoopId: loop.id, reason },
        actor: this.loopActor,
        correlationId: loop.correlationId ?? loop.id,
      },
    ]);
    await recordAudit(db, {
      projectId: loop.projectId,
      actor: this.loopActor,
      action: "qa_loop.escalated",
      targetType: "task",
      targetId: loop.taskId,
      metadata: { qaLoopId: loop.id, reason, qaRuns: loop.qaRuns },
      correlationId: loop.correlationId,
    });
    logger.warn({ qaLoopId: loop.id, taskId: loop.taskId, reason }, "qa loop escalated");
  }

  // ---------------------------------------------------------------- runs

  private async assertBudget(projectId: string): Promise<void> {
    const budget = await projectBudget(this.deps.db, projectId, this.deps.config.projectBudgetUsd);
    if (budget.exhausted) {
      atlasMetrics().budgetStop("project", COMPONENTS.qa);
      throw new QaCommandError("budget_exceeded", budgetExceededMessage(budget));
    }
  }

  private async launch(
    task: TaskRecord,
    options: { replan: boolean; preview: PreviewSpec | null; loopId: string | null },
    correlationId: string,
  ): Promise<QaExecution> {
    const { db } = this.deps;
    const workspace = await getLiveWorkspace(db, task.projectId);
    if (!workspace) {
      throw new QaCommandError(
        "conflict",
        "The project has no workspace; run the developer on this task first",
      );
    }
    const defects = await listDefects(db, { sourceTaskId: task.id });
    const [busy] = await db
      .select({ id: schema.agentRuns.id })
      .from(schema.agentRuns)
      .where(
        and(
          inArray(schema.agentRuns.taskId, [task.id, ...defects.map((d) => d.defectTaskId)]),
          notInArray(schema.agentRuns.status, [...TERMINAL_AGENT_STATUSES]),
        ),
      )
      .limit(1);
    if (busy) throw new QaCommandError("conflict", "A run is still working on this task's branch");

    const previous = await this.latestQaRun(task.id);
    // An explicit preview wins, then the last run's, then the project template's (ADR-015).
    const preview: PreviewSpec = options.preview ??
      previous?.input.preview ??
      (await this.deps.factory?.previewSpecFor(task.projectId)) ?? { kind: "static" };
    const testPlanDocumentId = options.replan ? null : await this.latestPlanDocument(task.id);
    const input: QaRunInput = {
      kind: "qa_verification",
      taskId: task.id,
      workspaceId: workspace.id,
      branch: taskBranchName(task.planKey ?? task.id.slice(0, 8)),
      preview,
      testPlanDocumentId,
      qaLoopId: options.loopId,
    };
    const definition = this.deps.registry.get(QA_KEY);
    let run: AgentRunRow;
    try {
      run = await createAgentRun(db, {
        agentId: this.deps.agentId,
        projectId: task.projectId,
        taskId: task.id,
        provider: this.deps.provider.name,
        model: this.deps.config.model,
        promptVersion: definition.promptVersion,
        correlationId,
        input,
        traceId: activeTraceIds()?.traceId ?? null,
        instanceId: INSTANCE_ID,
      });
    } catch (error) {
      if (getPgErrorDetails(error)?.code === PG_ERROR_CODES.uniqueViolation) {
        throw new QaCommandError("conflict", "A QA run is already active for this project");
      }
      throw error;
    }
    if (options.loopId) {
      const loop = await getQaLoop(db, options.loopId);
      if (loop) await updateQaLoop(db, loop.id, ["active"], { qaRuns: loop.qaRuns + 1 });
    }

    if (this.deps.dispatcher) {
      try {
        await this.deps.dispatcher.dispatch({ kind: "qa_run", id: run.id, correlationId });
      } catch (error) {
        this.deps.logger.error({ err: error, runId: run.id }, "QA run could not be queued");
        await transitionAgentRun(db, run.id, ["queued"], "failed", {
          endedAt: new Date(),
          error: {
            failureClass: "provider_error",
            code: "dispatch_failed",
            message: "The run could not be queued for a worker",
            retryable: true,
          },
        });
        throw new QaCommandError("conflict", "The QA run could not be queued; try again");
      }
    } else {
      this.launchLocal(run, task, input, correlationId);
    }
    return { agentRunId: run.id, taskId: task.id, qaLoopId: options.loopId, status: "queued" };
  }

  private launchLocal(
    run: AgentRunRow,
    task: TaskRecord,
    input: QaRunInput,
    correlationId: string,
  ): InFlight {
    const entry: InFlight = {
      controller: new AbortController(),
      reason: null,
      promise: Promise.resolve(),
    };
    entry.promise = observeRun(this.deps.db, run, QA_KEY, COMPONENTS.qa, () =>
      this.execute(run, task, input, correlationId, entry),
    ).finally(() => {
      this.inFlight.delete(run.id);
      if (input.qaLoopId) this.schedule(input.qaLoopId);
    });
    this.inFlight.set(run.id, entry);
    return entry;
  }

  /**
   * Execute a queued QA run in this process (a worker, ADR-017). Duplicate deliveries and runs
   * that are no longer queued are no-ops.
   */
  async executeQueued(runId: string, instanceId: string = INSTANCE_ID): Promise<boolean> {
    const { db } = this.deps;
    const run = await getAgentRun(db, runId);
    if (run?.agentKey !== QA_KEY || run.status !== "queued") return false;
    if (run.cancelRequestedAt) {
      await transitionAgentRun(db, runId, ["queued"], "cancelled", {
        endedAt: new Date(),
        error: {
          failureClass: "cancelled",
          code: "cancelled",
          message: "Cancelled by a user before it started",
          retryable: true,
        },
      });
      return false;
    }
    if (!(await claimQueuedRun(db, runId, instanceId))) return false;
    const task = run.taskId ? await getTask(db, run.taskId) : null;
    const input = qaRunInputSchema.safeParse(run.input);
    if (!task || !input.success) {
      await transitionAgentRun(db, runId, ["queued"], "failed", {
        endedAt: new Date(),
        error: {
          failureClass: "validation_error",
          code: "invalid_job",
          message: "The queued run no longer matches a valid task",
          retryable: false,
        },
      });
      return false;
    }
    const entry = this.launchLocal(
      { ...run, instanceId },
      task,
      input.data,
      run.correlationId ?? `run:${runId}`,
    );
    await entry.promise;
    return true;
  }

  inFlightRunIds(): string[] {
    return [...this.inFlight.keys()];
  }

  /**
   * Queue mode (ADR-017): runs finish in workers, so the API advances active loops from persisted
   * state on an interval. `advance` is idempotent and waits while a run is active.
   */
  watchLoops(intervalMs: number): () => void {
    const timer = setInterval(() => {
      void listQaLoops(this.deps.db, { statuses: ["active"] })
        .then((loops) => {
          for (const loop of loops) this.schedule(loop.id);
        })
        .catch((error: unknown) => {
          this.deps.logger.warn({ err: error }, "QA loop watch failed");
        });
    }, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }

  private async latestQaRun(taskId: string): Promise<{ id: string; input: QaRunInput } | null> {
    const rows = await this.deps.db
      .select({ id: schema.agentRuns.id, input: schema.agentRuns.input })
      .from(schema.agentRuns)
      .where(
        and(eq(schema.agentRuns.taskId, taskId), eq(schema.agentRuns.agentId, this.deps.agentId)),
      )
      .orderBy(desc(schema.agentRuns.createdAt))
      .limit(1);
    const parsed = rows[0] ? qaRunInputSchema.safeParse(rows[0].input) : null;
    return rows[0] && parsed?.success ? { id: rows[0].id, input: parsed.data } : null;
  }

  private async latestPlanDocument(taskId: string): Promise<string | null> {
    const [row] = await this.deps.db
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .innerJoin(schema.agentRuns, eq(schema.agentRuns.id, schema.documents.agentRunId))
      .where(and(eq(schema.documents.type, "qa_test_plan"), eq(schema.agentRuns.taskId, taskId)))
      .orderBy(desc(schema.documents.createdAt))
      .limit(1);
    return row?.id ?? null;
  }

  private async execute(
    run: AgentRunRow,
    task: TaskRecord,
    input: QaRunInput,
    correlationId: string,
    entry: InFlight,
  ): Promise<void> {
    const { db, workspaces, config, logger } = this.deps;
    const signal = AbortSignal.any([
      entry.controller.signal,
      AbortSignal.timeout(config.runTimeoutMs),
    ]);
    const scratch = path.join(config.scratchRoot, run.id);
    let previewStarted = false;
    let workspaceId: string | null = null;
    const started = Date.now();
    const step = async (
      from: (typeof ACTIVE)[number],
      to: (typeof ACTIVE)[number] | "completed",
    ) => {
      if (signal.aborted) throw new Error("aborted");
      if (
        !(await transitionAgentRun(
          db,
          run.id,
          [from],
          to,
          to === "starting" ? { startedAt: new Date() } : {},
        ))
      ) {
        throw new RunFailure({
          failureClass: "cancelled",
          code: "cancelled",
          message: "The run was cancelled",
          retryable: true,
        });
      }
    };
    logger.info({ runId: run.id, taskId: task.id }, "qa run started");

    try {
      await step("queued", "starting");
      const workspace = await workspaces.ensureForProject(task.projectId, {
        actor: this.actor,
        correlationId,
      });
      workspaceId = workspace.id;
      const worktree = await ensureTaskWorktree(workspaces.provider, workspace.id, input.branch);
      const head = await this.git(workspace.id, ["-C", worktree.root, "rev-parse", "HEAD"]);

      await step("starting", "planning");
      const { plan, planDocumentId, limitations } = await this.obtainPlan(
        run,
        task,
        workspace.id,
        worktree,
        input,
        signal,
      );

      await step("planning", "testing");
      const preview = await startPreview(
        workspaces.provider,
        workspace.id,
        worktree.root,
        input.preview,
      );
      previewStarted = true;
      const output = await withSpan(
        "browser.run",
        {
          attributes: {
            [ATTR.agentRunId]: run.id,
            [ATTR.taskId]: task.id,
            "atlas.test_cases": plan.cases.length,
          },
        },
        () =>
          this.deps.browser.run({
            runId: run.id,
            workspaceId: workspace.id,
            baseUrl: preview.baseUrl,
            plan,
            artifactDir: scratch,
            stepTimeoutMs: config.stepTimeoutMs,
            caseTimeoutMs: config.caseTimeoutMs,
            timeoutMs: Math.max(10_000, config.runTimeoutMs - (Date.now() - started)),
            signal,
          }),
      );
      await stopPreview(workspaces.provider, workspace.id);
      previewStarted = false;

      await step("testing", "reviewing");
      await this.review(
        run,
        task,
        input,
        plan,
        planDocumentId,
        limitations,
        output,
        head,
        correlationId,
      );
    } catch (error) {
      await this.fail(run, error, entry.reason, signal);
    } finally {
      if (previewStarted && workspaceId)
        await stopPreview(workspaces.provider, workspaceId).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async git(workspaceId: string, args: string[]): Promise<string> {
    const result = await this.deps.workspaces.provider.execute(workspaceId, {
      argv: ["git", ...args],
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
    });
    return result.exitCode === 0 ? result.stdout.trim() : "";
  }

  private async obtainPlan(
    run: AgentRunRow,
    task: TaskRecord,
    workspaceId: string,
    worktree: TaskWorktree,
    input: QaRunInput,
    signal: AbortSignal,
  ): Promise<{ plan: TestPlan; planDocumentId: string; limitations: string[] }> {
    const { db, documents } = this.deps;
    const openDefects = (
      await listDefects(db, { sourceTaskId: task.id, statuses: ["open", "escalated"] })
    ).map((d) => ({
      testCaseKey: d.testCaseKey,
      title: d.title,
    }));
    if (input.testPlanDocumentId) {
      const stored = await documents.readById(db, input.testPlanDocumentId, qaPlanDocumentSchema);
      const keys = new Set(stored.plan.cases.map((c) => c.key));
      if (openDefects.every((d) => keys.has(d.testCaseKey))) {
        return {
          plan: stored.plan,
          planDocumentId: input.testPlanDocumentId,
          limitations: stored.plan.limitations,
        };
      }
    }

    const definition = this.deps.registry.get(QA_KEY);
    const changed = await this.git(workspaceId, [
      "-C",
      worktree.root,
      "diff",
      "--name-only",
      `${worktree.baseCommit}..HEAD`,
    ]);
    const result = await runQaPlanner(
      {
        task: { planKey: task.planKey, title: task.title, description: task.description },
        acceptanceCriteria: task.acceptanceCriteria,
        changedFiles: changed.split("\n").filter(Boolean).slice(0, 100),
        excerpts: await this.siteExcerpts(workspaceId, worktree),
        openDefects,
      },
      {
        provider: this.deps.provider,
        model: this.deps.config.model,
        effort: this.deps.config.effort,
        system: definition.systemInstructions,
        maxOutputTokens: this.deps.config.maxOutputTokens,
        signal,
      },
    );
    await this.recordPlannerUsage(run, result.calls);
    if (!result.ok) throw new RunFailure(result.error);

    const doc = pendingDocument("qa_test_plan", `QA test plan ${task.planKey ?? task.id}`, {
      taskId: task.id,
      plan: result.plan,
      uncoveredCriteria: result.uncovered,
    });
    const stored = await documents.store(task.projectId, [doc]);
    try {
      await db.transaction(async (tx) => {
        await documents.insert(tx, task.projectId, stored, run.id, this.actor);
      });
    } catch (error) {
      await documents.discard(stored);
      throw error;
    }
    return { plan: result.plan, planDocumentId: doc.id, limitations: result.plan.limitations };
  }

  /** Read-only excerpts of up to three HTML pages so the plan can use real labels and text. */
  private async siteExcerpts(
    workspaceId: string,
    worktree: TaskWorktree,
  ): Promise<ContextExcerpt[]> {
    const { workspaces } = this.deps;
    const row = await workspaces.get(workspaceId);
    if (!row) return [];
    const session = workspaces.session(row, worktree.root);
    try {
      const listing = await session.listFiles(".", { maxEntries: 300, maxDepth: 4 });
      const pages = listing.entries
        .filter((e) => e.type === "file" && e.path.endsWith(".html"))
        .map((e) => e.path)
        .sort(
          (a, b) =>
            (a.endsWith("index.html") ? -1 : 0) - (b.endsWith("index.html") ? -1 : 0) ||
            a.length - b.length,
        )
        .slice(0, 3);
      const excerpts: ContextExcerpt[] = [];
      for (const page of pages) {
        const file = await session.readFile(page);
        if (!file.binary) excerpts.push({ title: page, text: file.content.slice(0, 3_000) });
      }
      return excerpts;
    } catch {
      return [];
    }
  }

  private async review(
    run: AgentRunRow,
    task: TaskRecord,
    input: QaRunInput,
    plan: TestPlan,
    planDocumentId: string,
    limitations: string[],
    output: BrowserRunOutput,
    head: string,
    correlationId: string,
  ): Promise<void> {
    const { db, documents, storage, config } = this.deps;
    const results = new Map(output.result.cases.map((c) => [c.key, c]));
    const report = pendingDocument("qa_report", `QA report ${task.planKey ?? task.id}`, {});

    // 1. Evidence: screenshots and traces become artifacts.
    const rows = [];
    for (const file of output.files) {
      const bytes = await readFile(file.path);
      const object = await storage.put(
        `projects/${task.projectId}/qa/${run.id}/${file.name.toLowerCase()}`,
        bytes,
      );
      rows.push({
        projectId: task.projectId,
        taskId: task.id,
        type: file.name.endsWith(".zip") ? "qa_trace" : "qa_screenshot",
        storageUri: object.uri,
        metadata: {
          name: file.name,
          agentRunId: run.id,
          testCaseKey: file.name.split("-")[0] ?? null,
          contentType: contentTypeFor(file.name),
          sizeBytes: object.sizeBytes,
          sha256: object.sha256,
        },
      });
    }
    const artifacts = await insertArtifacts(db, rows);
    const artifactsByCase = new Map<string, string[]>();
    for (const a of artifacts) {
      const key = String(a.metadata["testCaseKey"]);
      artifactsByCase.set(key, [...(artifactsByCase.get(key) ?? []), a.id]);
    }
    const evidenceFor = (key: string) =>
      `artifacts ${(artifactsByCase.get(key) ?? []).join(", ") || "none"}; report ${report.id}`;
    const acceptanceResults = evaluateCriteria(task.acceptanceCriteria, plan, results, evidenceFor);

    // 2. Defects: open new ones, re-open or escalate still-failing ones, verify fixed ones.
    const opened: string[] = [];
    const stillFailing: string[] = [];
    const verified: string[] = [];
    const taskMoves: {
      taskId: string;
      to: TaskStatus;
      reason: string;
      evidence?: { acceptanceResults: AcceptanceResult[]; deliverableRefs: string[] };
    }[] = [];
    const existing = await listDefects(db, {
      sourceTaskId: task.id,
      statuses: ["open", "escalated"],
    });
    await db.transaction(async (tx) => {
      const developer = (await agentIdsByKey(tx)).get(DEVELOPER_KEY);
      if (!developer) throw new Error("full-stack-developer is not registered");
      const events: TaskEventInput[] = [];
      for (const testCase of plan.cases) {
        const result = results.get(testCase.key);
        if (!result || result.status === "error") continue;
        const defect = existing.find((d) => d.testCaseKey === testCase.key);
        const evidence = {
          artifactIds: artifactsByCase.get(testCase.key) ?? [],
          consoleErrors: result.consoleErrors,
          failedRequests: result.failedRequests,
          finalPath: result.finalPath,
          reportDocumentId: report.id,
        };
        if (result.status === "failed") {
          const repro = reproduction(testCase, result);
          if (!defect) {
            const [defectTask] = await insertTasks(tx, [
              {
                projectId: task.projectId,
                kind: "defect",
                parentTaskId: task.id,
                workflowRunId: task.workflowRunId,
                planKey: `${task.planKey ?? "T"}-${testCase.key}`,
                milestoneKey: task.milestoneKey,
                title: `Fix: ${testCase.title}`.slice(0, 200),
                description: [
                  `QA test case ${testCase.key} failed for criterion: ${testCase.criterion}`,
                  "",
                  "Steps to reproduce:",
                  ...repro.steps.map((s, i) => `${String(i + 1)}. ${s}`),
                  "",
                  `Expected: ${repro.expected}`,
                  `Actual: ${repro.actual}`,
                ].join("\n"),
                status: "ready",
                priority: SEVERITY_PRIORITY[testCase.severityIfFails],
                acceptanceCriteria: [defectCriterion(testCase)],
                assignedAgentId: developer.id,
              },
            ]);
            if (!defectTask) throw new Error("defect task insert returned no row");
            const row = await insertDefect(tx, {
              projectId: task.projectId,
              sourceTaskId: task.id,
              defectTaskId: defectTask.id,
              foundByRunId: run.id,
              lastCheckedRunId: run.id,
              testCaseKey: testCase.key,
              criterion: testCase.criterion,
              severity: testCase.severityIfFails,
              title: `${testCase.title}: ${repro.actual}`.slice(0, 300),
              reproductionSteps: repro.steps,
              expected: repro.expected,
              actual: repro.actual,
              evidence,
            });
            opened.push(row.id);
            events.push(
              {
                projectId: task.projectId,
                taskId: defectTask.id,
                eventType: "task.created",
                payload: {
                  kind: "defect",
                  parentTaskId: task.id,
                  defectId: row.id,
                  status: "ready",
                  ownerKey: DEVELOPER_KEY,
                },
                actor: this.actor,
                correlationId,
              },
              {
                projectId: task.projectId,
                taskId: task.id,
                eventType: "task.defect_reported",
                payload: {
                  defectId: row.id,
                  defectTaskId: defectTask.id,
                  testCaseKey: testCase.key,
                  severity: row.severity,
                },
                actor: this.actor,
                correlationId,
              },
            );
          } else {
            const defectTask = await getTask(tx, defect.defectTaskId);
            const attempted = defectTask?.status === "in_review";
            const fixAttempts = defect.fixAttempts + (attempted ? 1 : 0);
            const status =
              defect.status === "escalated" || fixAttempts >= config.maxFixAttempts
                ? "escalated"
                : "open";
            await updateDefect(tx, defect.id, {
              status,
              fixAttempts,
              lastCheckedRunId: run.id,
              actual: repro.actual,
              evidence,
            });
            stillFailing.push(defect.id);
            if (attempted) {
              const note = `QA run ${run.id}: still failing (fix attempt ${String(fixAttempts)} of ${String(config.maxFixAttempts)})`;
              taskMoves.push({ taskId: defectTask.id, to: "failed", reason: note });
              if (status === "open")
                taskMoves.push({
                  taskId: defectTask.id,
                  to: "ready",
                  reason: "Re-opened for another fix attempt",
                });
            }
          }
        } else if (defect) {
          await updateDefect(tx, defect.id, {
            status: "verified",
            lastCheckedRunId: run.id,
            evidence,
          });
          verified.push(defect.id);
          const defectTask = await getTask(tx, defect.defectTaskId);
          if (defectTask?.status === "in_review") {
            taskMoves.push({
              taskId: defectTask.id,
              to: "completed",
              reason: `Verified fixed by QA run ${run.id}`,
              evidence: {
                acceptanceResults: [
                  {
                    criterion: defectCriterion(testCase),
                    result: "pass",
                    evidence: `QA run ${run.id}: ${testCase.key} passed; ${evidenceFor(testCase.key)}`,
                  },
                ],
                deliverableRefs: [report.id],
              },
            });
          } else if (
            defectTask &&
            ["ready", "blocked", "failed", "pending"].includes(defectTask.status)
          ) {
            taskMoves.push({
              taskId: defectTask.id,
              to: "cancelled",
              reason: `No longer reproduces (QA run ${run.id})`,
            });
          }
        }
      }
      await recordTaskEvents(tx, events);
      if (opened.length > 0) {
        await recordAudit(tx, {
          projectId: task.projectId,
          actor: this.actor,
          action: "defects.reported",
          targetType: "task",
          targetId: task.id,
          metadata: { agentRunId: run.id, defectIds: opened },
          correlationId,
        });
      }
    });

    const remaining = await listDefects(db, {
      sourceTaskId: task.id,
      statuses: ["open", "escalated"],
    });
    const passed =
      acceptanceResults.every((r) => r.result === "pass") &&
      output.result.cases.every((c) => c.status === "passed") &&
      remaining.length === 0;

    // 3. Report and run completion.
    const content: QaReport = {
      taskId: task.id,
      agentRunId: run.id,
      testPlanDocumentId: planDocumentId,
      branch: input.branch,
      head,
      results: output.result.cases.map((c) => ({
        ...c,
        artifactIds: artifactsByCase.get(c.key) ?? [],
      })),
      acceptanceResults,
      defects: { opened, stillFailing, verified },
      passed,
      limitations: [...limitations, `Browser: ${output.result.browser}`],
    };
    const [stored] = await documents.store(task.projectId, [{ ...report, content }]);
    if (!stored) throw new Error("QA report was not stored");
    try {
      await db.transaction(async (tx) => {
        await documents.insert(tx, task.projectId, [stored], run.id, this.actor);
        const done = await transitionAgentRun(tx, run.id, ["reviewing"], "completed", {
          endedAt: new Date(),
          outcome: passed ? "qa_passed" : "qa_failed",
        });
        if (!done)
          throw new RunFailure({
            failureClass: "cancelled",
            code: "cancelled",
            message: "The run was cancelled",
            retryable: true,
          });
        await recordTaskEvents(tx, [
          {
            projectId: task.projectId,
            taskId: task.id,
            eventType: "task.qa_completed",
            payload: {
              agentRunId: run.id,
              passed,
              reportDocumentId: report.id,
              failedCases: output.result.cases
                .filter((c) => c.status === "failed")
                .map((c) => c.key),
              opened: opened.length,
              stillFailing: stillFailing.length,
              verified: verified.length,
            },
            actor: this.actor,
            correlationId,
          },
        ]);
      });
    } catch (error) {
      await documents.discard([stored]);
      throw error;
    }

    // 4. Task moves (each guarded by the task lifecycle). The task completes only on QA evidence.
    const ctx = { actor: this.actor, correlationId };
    for (const move of taskMoves) {
      await this.deps.tasks
        .transition(
          move.taskId,
          {
            to: move.to,
            reason: move.reason,
            ...(move.evidence ? { evidence: move.evidence } : {}),
          },
          ctx,
        )
        .catch((error: unknown) => {
          this.deps.logger.warn(
            { err: error, taskId: move.taskId, to: move.to },
            "could not move defect task",
          );
        });
    }
    if (passed) {
      await this.deps.tasks.transition(
        task.id,
        {
          to: "completed",
          reason: `QA run ${run.id} passed every acceptance criterion`,
          evidence: { acceptanceResults, deliverableRefs: [report.id, planDocumentId] },
        },
        ctx,
      );
    }
    this.deps.logger.info(
      { runId: run.id, taskId: task.id, passed, opened: opened.length, verified: verified.length },
      "qa run completed",
    );
  }

  private async fail(
    run: AgentRunRow,
    error: unknown,
    reason: "cancelled" | "shutdown" | null,
    signal: AbortSignal,
  ): Promise<void> {
    let failure: AgentRunError;
    if (reason === "cancelled") {
      failure = {
        failureClass: "cancelled",
        code: "cancelled",
        message: "Cancelled by a user",
        retryable: true,
      };
    } else if (reason === "shutdown") {
      failure = {
        failureClass: "interrupted",
        code: "interrupted",
        message: "The run was interrupted by a service shutdown",
        retryable: true,
      };
    } else if (signal.aborted) {
      failure = {
        failureClass: "timeout",
        code: "run_timeout",
        message: "The QA run exceeded its time limit",
        retryable: true,
      };
    } else if (error instanceof RunFailure) {
      failure = error.error;
    } else if (error instanceof ProviderError) {
      failure = {
        failureClass: error.failureClass,
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      };
    } else if (error instanceof WorkspaceError) {
      failure = {
        failureClass: "workspace_error",
        code: error.code,
        message: error.message,
        retryable: true,
      };
    } else {
      this.deps.logger.error({ err: error, runId: run.id }, "qa run failed unexpectedly");
      failure = {
        failureClass: "tool_error",
        code: "internal_error",
        message: "The QA run failed unexpectedly; see server logs",
        retryable: true,
      };
    }
    await transitionAgentRun(
      this.deps.db,
      run.id,
      ACTIVE,
      failure.failureClass === "cancelled" ? "cancelled" : "failed",
      {
        endedAt: new Date(),
        error: failure,
      },
    ).catch((e: unknown) => {
      this.deps.logger.error({ err: e, runId: run.id }, "failed to record qa run failure");
    });
    this.deps.logger.warn({ runId: run.id, error: failure }, "qa run did not complete");
  }

  private async recordPlannerUsage(
    run: AgentRunRow,
    calls: readonly ModelCallRecord[],
  ): Promise<void> {
    if (calls.length === 0) return;
    await recordModelUsage(
      this.deps.db,
      calls.map((call) => {
        const usage = call.result?.usage ?? {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        };
        const model = call.result?.servedModel ?? this.deps.config.model;
        return {
          agentRunId: run.id,
          projectId: run.projectId,
          provider: this.deps.provider.name,
          model,
          requestedModel: this.deps.config.model,
          purpose: call.purpose === "generate" ? "qa_plan" : "qa_plan_repair",
          succeeded: call.error === null,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          estimatedCostUsd: estimateCostUsd(model, usage),
          pricingVersion: PRICING_VERSION,
          providerRequestId: call.result?.providerRequestId ?? null,
          durationMs: call.result?.durationMs ?? null,
        };
      }),
    );
  }
}
