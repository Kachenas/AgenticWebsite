import {
  PRICING_VERSION,
  ProviderError,
  estimateCostUsd,
  type CodingRunResult,
  type CodingRuntime,
  type CodingTool,
  type Effort,
} from "@atlas/agent-runtime";
import {
  DEVELOPER_OUTPUT_SCHEMA,
  buildDeveloperPrompt,
  type AgentRegistry,
  type ContextExcerpt,
} from "@atlas/agents";
import {
  TERMINAL_AGENT_STATUSES,
  type AgentRunError,
  type AgentRunOutcome,
  developerRunInputSchema,
  type DeveloperRunInput,
  type TaskExecution,
  type ToolCall,
} from "@atlas/contracts";
import {
  PG_ERROR_CODES,
  claimQueuedRun,
  createAgentRun,
  requestRunCancel,
  getAgentRun,
  getDocument,
  getPgErrorDetails,
  getTask,
  listToolCalls,
  recordAudit,
  recordModelUsage,
  schema,
  transitionAgentRun,
  type Actor,
  type AgentRunRow,
  type AtlasDatabase,
  type TaskRecord,
  type ToolCallRow,
  type WorkspaceRow,
} from "@atlas/database";
import { COMPONENTS, INSTANCE_ID, activeTraceIds, atlasMetrics } from "@atlas/observability";
import { ToolExecutor } from "@atlas/tools";
import {
  WorkspaceError,
  REPO_DIR,
  commitWorktree,
  ensureTaskWorktree,
  scanForSecrets,
  taskBranchName,
  worktreeStatus,
  type TaskWorktree,
} from "@atlas/workspace";
import { and, desc, eq, notInArray } from "drizzle-orm";
import type { z } from "zod";

import type { Logger } from "../agent-step.js";
import { budgetExceededMessage, projectBudget, runAllowanceUsd } from "../budget.js";
import { observeRun } from "../observe.js";
import {
  pendingDocument,
  projectPlanContentSchema,
  requirementsContentSchema,
  type DocumentStore,
} from "../documents.js";
import type { ExecutionDispatcher } from "../execution.js";
import type { WebsiteFactory } from "../factory/service.js";
import type { TaskService } from "../tasks/service.js";
import type { WorkspaceService } from "../workspaces/service.js";

export const DEVELOPER_KEY = "full-stack-developer" as const;
const ACTIVE = ["queued", "starting", "working"] as const;
const EXCERPT_LIMIT = 6_000;

type DeveloperOutput = z.infer<typeof DEVELOPER_OUTPUT_SCHEMA>;
type AbortReason = "cancelled" | "shutdown";

export class DeveloperCommandError extends Error {
  override readonly name = "DeveloperCommandError";
  constructor(
    readonly code: "not_found" | "conflict" | "budget_exceeded",
    message: string,
  ) {
    super(message);
  }
}

export interface DeveloperRunFinished {
  runId: string;
  taskId: string;
  status: string;
  outcome: AgentRunOutcome | null;
}

export interface DeveloperConfig {
  model: string;
  effort: Effort;
  /** Upper bound on one run; the agent definition's timeout applies if lower. */
  runTimeoutMs: number;
  /** Total model spend allowed per project (shared with planning). */
  projectBudgetUsd: number;
}

export interface DeveloperServiceDeps {
  db: AtlasDatabase;
  documents: DocumentStore;
  tasks: TaskService;
  registry: AgentRegistry;
  workspaces: WorkspaceService;
  runtime: CodingRuntime;
  agentId: string;
  /** Queue for remote execution (ADR-017); runs execute in this process when absent. */
  dispatcher?: ExecutionDispatcher;
  /** Website factory (ADR-015): scaffolds the approved template before the first task. */
  factory?: Pick<WebsiteFactory, "ensureScaffold" | "developerContext">;
  config: DeveloperConfig;
  logger: Logger;
}

interface InFlight {
  controller: AbortController;
  reason: AbortReason | null;
  promise: Promise<void>;
}

class RunFailure extends Error {
  constructor(
    readonly error: AgentRunError,
    readonly taskStatus: "blocked" | "failed" = "blocked",
  ) {
    super(error.message);
  }
}

function excerpt(text: string): string {
  return text.length > EXCERPT_LIMIT ? `${text.slice(0, EXCERPT_LIMIT)}\n…(truncated)` : text;
}

export function toToolCallDto(row: ToolCallRow): ToolCall {
  return {
    id: row.id,
    projectId: row.projectId,
    agentRunId: row.agentRunId,
    taskId: row.taskId,
    workspaceId: row.workspaceId,
    toolName: row.toolName,
    status: row.status,
    inputSummary: row.inputSummary,
    outputSummary: row.outputSummary,
    error: row.error
      ? {
          code: row.error.code as NonNullable<ToolCall["error"]>["code"],
          message: row.error.message,
        }
      : null,
    durationMs: row.durationMs,
    sequence: row.sequence,
    startedAt: row.startedAt.toISOString(),
  };
}

/**
 * Full-stack Developer execution (Phase 5, ADR-009): runs a ready task on its own branch in the
 * project workspace through a coding runtime, with every tool call authorized and recorded.
 *
 * Lifecycle: task `ready → in_progress`, run `queued → starting → working → completed`, then the
 * branch is committed, an implementation report is stored, and the task moves to `in_review`.
 * Agent claims are not evidence: the task is never completed by the developer itself.
 * Cancellation, failures, and restarts leave the task `blocked` with its worktree intact.
 */
export class DeveloperExecutionService {
  private readonly inFlight = new Map<string, InFlight>();
  private readonly listeners: ((event: DeveloperRunFinished) => void)[] = [];
  private readonly actor: Actor = { type: "agent", id: DEVELOPER_KEY };

  constructor(private readonly deps: DeveloperServiceDeps) {}

  async start(
    taskId: string,
    ctx: { actor: Actor; correlationId: string },
  ): Promise<TaskExecution> {
    const { db, registry, config } = this.deps;
    const definition = registry.get(DEVELOPER_KEY);
    if (!definition.executionEnabled) {
      throw new DeveloperCommandError(
        "conflict",
        "The Full-stack Developer cannot be executed yet",
      );
    }
    const task = await getTask(db, taskId);
    if (!task) throw new DeveloperCommandError("not_found", "Task not found");
    if (task.ownerKey !== DEVELOPER_KEY) {
      throw new DeveloperCommandError(
        "conflict",
        "Only tasks assigned to the Full-stack Developer can be executed",
      );
    }
    if (task.status !== "ready") {
      throw new DeveloperCommandError(
        "conflict",
        `Only ready tasks can be executed (task is ${task.status})`,
      );
    }
    const budget = await projectBudget(db, task.projectId, config.projectBudgetUsd);
    if (budget.exhausted) {
      atlasMetrics().budgetStop("project", COMPONENTS.developer);
      throw new DeveloperCommandError("budget_exceeded", budgetExceededMessage(budget));
    }

    // A defect is fixed on its parent task's branch, where QA found it (ADR-010).
    const branchOwner =
      task.kind === "defect" && task.parentTaskId ? await getTask(db, task.parentTaskId) : task;
    if (!branchOwner) throw new DeveloperCommandError("not_found", "Parent task not found");
    const [qaActive] = await db
      .select({ id: schema.agentRuns.id })
      .from(schema.agentRuns)
      .where(
        and(
          eq(schema.agentRuns.taskId, branchOwner.id),
          notInArray(schema.agentRuns.status, [...TERMINAL_AGENT_STATUSES]),
        ),
      )
      .limit(1);
    if (qaActive) {
      throw new DeveloperCommandError(
        "conflict",
        "Another run is using this task's branch; wait for it to finish",
      );
    }
    const branch = taskBranchName(branchOwner.planKey ?? branchOwner.id.slice(0, 8));
    const handoff = await this.deps.tasks.buildHandoff(taskId, ctx.correlationId);
    const input: DeveloperRunInput = {
      kind: "developer_task",
      taskId,
      workspaceId: null,
      branch,
      baseCommit: null,
      contextRefIds: handoff.contextRefs.map((r) => r.idOrPath),
    };

    let run: AgentRunRow;
    try {
      run = await createAgentRun(db, {
        agentId: this.deps.agentId,
        projectId: task.projectId,
        taskId,
        provider: this.deps.runtime.name,
        model: config.model,
        promptVersion: definition.promptVersion,
        correlationId: ctx.correlationId,
        input,
        traceId: activeTraceIds()?.traceId ?? null,
        instanceId: INSTANCE_ID,
      });
    } catch (error) {
      if (getPgErrorDetails(error)?.code === PG_ERROR_CODES.uniqueViolation) {
        throw new DeveloperCommandError(
          "conflict",
          "A developer run is already active for this project",
        );
      }
      throw error;
    }

    try {
      await this.deps.tasks.transition(
        taskId,
        { to: "in_progress", reason: `Developer run ${run.id} started` },
        ctx,
      );
    } catch (error) {
      await transitionAgentRun(db, run.id, ["queued"], "cancelled", {
        endedAt: new Date(),
        error: {
          failureClass: "cancelled",
          code: "task_not_startable",
          message: "The task could not be started",
          retryable: false,
        },
      });
      throw error;
    }

    // Who started agent work is audited (Phase 11 review).
    await recordAudit(db, {
      projectId: task.projectId,
      actor: ctx.actor,
      action: "agent_run.started",
      targetType: "agent_run",
      targetId: run.id,
      metadata: { agentKey: DEVELOPER_KEY, taskId, branch },
      correlationId: ctx.correlationId,
    });

    if (this.deps.dispatcher) {
      try {
        await this.deps.dispatcher.dispatch({
          kind: "developer_run",
          id: run.id,
          correlationId: ctx.correlationId,
        });
      } catch (error) {
        this.deps.logger.error({ err: error, runId: run.id }, "developer run could not be queued");
        await transitionAgentRun(db, run.id, ["queued"], "failed", {
          endedAt: new Date(),
          error: {
            failureClass: "provider_error",
            code: "dispatch_failed",
            message: "The run could not be queued for a worker",
            retryable: true,
          },
        });
        await this.blockTask(taskId, "The developer run could not be queued for a worker");
        throw new DeveloperCommandError("conflict", "The run could not be queued; try again");
      }
      return { agentRunId: run.id, taskId, workspaceId: null, status: "queued" };
    }
    this.launch(run, task, branch, ctx.correlationId);
    return { agentRunId: run.id, taskId, workspaceId: null, status: "queued" };
  }

  /**
   * Execute a queued run in this process (a worker, ADR-017). Returns false when the run is no
   * longer queued (already taken, finished, or cancelled): duplicate job deliveries are no-ops.
   */
  async executeQueued(runId: string, instanceId: string = INSTANCE_ID): Promise<boolean> {
    const { db } = this.deps;
    const run = await getAgentRun(db, runId);
    if (run?.agentKey !== DEVELOPER_KEY || run.status !== "queued") return false;
    if (run.cancelRequestedAt) {
      if (
        await transitionAgentRun(db, runId, ["queued"], "cancelled", {
          endedAt: new Date(),
          error: {
            failureClass: "cancelled",
            code: "cancelled",
            message: "Cancelled by a user before it started",
            retryable: true,
          },
        })
      ) {
        if (run.taskId) await this.blockTask(run.taskId, "Developer run cancelled");
      }
      return false;
    }
    if (!(await claimQueuedRun(db, runId, instanceId))) return false;
    const task = run.taskId ? await getTask(db, run.taskId) : null;
    const input = developerRunInputSchema.safeParse(run.input);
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
    const entry = this.launch(
      { ...run, instanceId },
      task,
      input.data.branch,
      run.correlationId ?? `run:${runId}`,
    );
    await entry.promise;
    return true;
  }

  /** Runs executing in this process (workers poll these for cancellation requests). */
  inFlightRunIds(): string[] {
    return [...this.inFlight.keys()];
  }

  private launch(
    run: AgentRunRow,
    task: TaskRecord,
    branch: string,
    correlationId: string,
  ): InFlight {
    const { db } = this.deps;
    const taskId = task.id;
    const controller = new AbortController();
    const entry: InFlight = { controller, reason: null, promise: Promise.resolve() };
    entry.promise = observeRun(db, run, DEVELOPER_KEY, COMPONENTS.developer, () =>
      this.execute(run, task, branch, correlationId, entry),
    ).finally(async () => {
      this.inFlight.delete(run.id);
      const final = await getAgentRun(db, run.id).catch(() => null);
      for (const listener of this.listeners) {
        listener({
          runId: run.id,
          taskId,
          status: final?.status ?? "failed",
          outcome: final?.outcome ?? null,
        });
      }
    });
    this.inFlight.set(run.id, entry);
    return entry;
  }

  /** Cancel a developer run. Work already written stays in the worktree. */
  async cancel(runId: string, ctx?: { actor: Actor; correlationId: string }): Promise<void> {
    const known = await getAgentRun(this.deps.db, runId);
    if (ctx && known) {
      await recordAudit(this.deps.db, {
        projectId: known.projectId,
        actor: ctx.actor,
        action: "agent_run.cancel_requested",
        targetType: "agent_run",
        targetId: runId,
        metadata: { agentKey: known.agentKey, status: known.status },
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
    if (!run) throw new DeveloperCommandError("not_found", "Agent run not found");
    if (run.agentKey !== DEVELOPER_KEY) {
      throw new DeveloperCommandError("conflict", "Only developer runs can be cancelled here");
    }
    if ((TERMINAL_AGENT_STATUSES as readonly string[]).includes(run.status)) return;
    // Queue mode (ADR-017): a run claimed by a live worker is cancelled by that worker, which
    // polls for the request. Queued runs are cancelled here; no worker can claim them afterwards.
    if (this.deps.dispatcher && run.status !== "queued" && run.instanceId !== INSTANCE_ID) {
      await requestRunCancel(this.deps.db, runId);
      return;
    }
    // Not running in this process (e.g. left over from a crash): record it as cancelled.
    await transitionAgentRun(this.deps.db, runId, [run.status], "cancelled", {
      endedAt: new Date(),
      error: {
        failureClass: "cancelled",
        code: "cancelled",
        message: "Cancelled by a user",
        retryable: true,
      },
    });
    if (run.taskId) await this.blockTask(run.taskId, "Developer run cancelled");
  }

  /** Agent run status by id (any agent), for API existence checks and responses. */
  async runStatus(runId: string): Promise<{ agentKey: string; status: string } | null> {
    const run = await getAgentRun(this.deps.db, runId);
    return run ? { agentKey: run.agentKey, status: run.status } : null;
  }

  async listToolCalls(runId: string): Promise<ToolCall[]> {
    return (await listToolCalls(this.deps.db, runId)).map(toToolCallDto);
  }

  /** Wait for every in-flight run, including runs started meanwhile (tests and shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()].map((e) => e.promise));
    }
  }

  /** Number of runs executing in this process. */
  activeRuns(): number {
    return this.inFlight.size;
  }

  /** Be told when a run ends (e.g. so the QA loop can continue). Listeners must not throw. */
  onRunFinished(listener: (event: DeveloperRunFinished) => void): void {
    this.listeners.push(listener);
  }

  /** Abort in-flight runs; they record themselves as interrupted and block their tasks. */
  async shutdown(): Promise<void> {
    for (const entry of this.inFlight.values()) {
      entry.reason = "shutdown";
      entry.controller.abort();
    }
    await this.idle();
  }

  /**
   * After a restart (once interrupted runs were marked failed): block developer tasks left
   * `in_progress` with no active run, so they can be retried explicitly. Returns their ids.
   */
  async recover(): Promise<string[]> {
    const { db } = this.deps;
    const stuck = await db
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.status, "in_progress"),
          eq(schema.tasks.assignedAgentId, this.deps.agentId),
        ),
      );
    const blocked: string[] = [];
    for (const { id } of stuck) {
      const [active] = await db
        .select({ id: schema.agentRuns.id })
        .from(schema.agentRuns)
        .where(
          and(
            eq(schema.agentRuns.taskId, id),
            notInArray(schema.agentRuns.status, [...TERMINAL_AGENT_STATUSES]),
          ),
        )
        .limit(1);
      if (active) continue;
      if (
        await this.blockTask(
          id,
          "The developer run was interrupted by a restart; the worktree was kept",
        )
      ) {
        blocked.push(id);
      }
    }
    return blocked;
  }

  // ---------------------------------------------------------------- execution

  private async execute(
    run: AgentRunRow,
    task: TaskRecord,
    branch: string,
    correlationId: string,
    entry: InFlight,
  ): Promise<void> {
    const { db, logger, workspaces } = this.deps;
    const signal = entry.controller.signal;
    let workspace: WorkspaceRow | null = null;
    let worktree: TaskWorktree | null = null;
    let codingResult: CodingRunResult | null = null;
    const tracked: { executor: ToolExecutor | null } = { executor: null };
    logger.info({ runId: run.id, taskId: task.id, branch }, "developer run started");

    try {
      if (
        !(await transitionAgentRun(db, run.id, ["queued"], "starting", { startedAt: new Date() }))
      ) {
        throw new RunFailure({
          failureClass: "cancelled",
          code: "cancelled",
          message: "The run was cancelled before it started",
          retryable: true,
        });
      }
      try {
        workspace = await workspaces.ensureForProject(task.projectId, {
          actor: this.actor,
          correlationId,
        });
        // Task branches start from the template scaffold on main (ADR-015).
        await this.deps.factory?.ensureScaffold(task.projectId, workspace, {
          actor: this.actor,
          correlationId,
        });
        worktree = await ensureTaskWorktree(workspaces.provider, workspace.id, branch);
      } catch (error) {
        if (signal.aborted) throw error;
        const message =
          error instanceof Error ? error.message : "The workspace could not be prepared";
        throw new RunFailure({
          failureClass: "workspace_error",
          code: "workspace_unavailable",
          message,
          retryable: true,
        });
      }
      const input: DeveloperRunInput = {
        ...(run.input as DeveloperRunInput),
        workspaceId: workspace.id,
        baseCommit: worktree.baseCommit,
      };
      await db.update(schema.agentRuns).set({ input }).where(eq(schema.agentRuns.id, run.id));
      if (!(await transitionAgentRun(db, run.id, ["starting"], "working"))) {
        throw new RunFailure({
          failureClass: "cancelled",
          code: "cancelled",
          message: "The run was cancelled",
          retryable: true,
        });
      }

      codingResult = await this.runAgent(
        run,
        task,
        workspace,
        worktree,
        correlationId,
        signal,
        tracked,
      );
      // A cancel that arrived while the runtime was finishing still wins.
      if (signal.aborted) throw new Error("aborted");
      const output = this.checkResult(codingResult);
      await this.complete(run, task, workspace, worktree, codingResult, output, correlationId);
    } catch (error) {
      // Let an aborted tool call finish its own cleanup before inspecting the worktree.
      await tracked.executor?.idle();
      await this.fail(run, task, workspace, worktree, error, entry.reason);
    } finally {
      if (codingResult) {
        await this.recordUsage(run, codingResult).catch((error: unknown) => {
          logger.error({ err: error, runId: run.id }, "failed to record developer usage");
        });
      }
    }
  }

  private async runAgent(
    run: AgentRunRow,
    task: TaskRecord,
    workspace: WorkspaceRow,
    worktree: TaskWorktree,
    correlationId: string,
    signal: AbortSignal,
    tracked: { executor: ToolExecutor | null },
  ): Promise<CodingRunResult> {
    const { db, registry, config, runtime } = this.deps;
    const definition = registry.get(DEVELOPER_KEY);
    const executor = new ToolExecutor(
      db,
      definition,
      this.deps.workspaces.session(workspace, worktree.root),
      {
        projectId: task.projectId,
        taskId: task.id,
        agentRunId: run.id,
        agentId: this.deps.agentId,
        workspaceId: workspace.id,
        correlationId,
        signal,
      },
    );
    tracked.executor = executor;
    const tools: CodingTool[] = executor.available().map((t) => ({
      name: t.name,
      description: t.description,
      input: t.input,
      invoke: async (input) => {
        const result = await executor.call(t.name, input);
        return {
          isError: !result.ok,
          text: JSON.stringify(result.ok ? result.data : { error: result.error }),
        };
      },
    }));

    const handoff = await this.deps.tasks.buildHandoff(task.id, correlationId);
    const prompt = buildDeveloperPrompt({
      handoff: { ...handoff, agentRunId: run.id, workspaceId: workspace.id },
      task: { title: task.title, description: task.description, planKey: task.planKey },
      branch: worktree.branch,
      excerpts: await this.loadExcerpts(task),
      toolNames: tools.map((t) => t.name),
    });
    // The run may spend what is left of the project budget, capped by the agent's own limit.
    const allowance = runAllowanceUsd(
      await projectBudget(db, task.projectId, config.projectBudgetUsd),
      definition.limits.maxEstimatedCostUsd,
    );
    return runtime.run({
      model: config.model,
      effort: config.effort,
      system: definition.systemInstructions,
      prompt,
      tools,
      outputSchema: DEVELOPER_OUTPUT_SCHEMA,
      maxTurns: definition.limits.maxIterations,
      maxBudgetUsd: Math.max(0.01, allowance),
      timeoutMs: Math.min(config.runTimeoutMs, definition.limits.timeoutSeconds * 1000),
      signal,
    });
  }

  private checkResult(result: CodingRunResult): DeveloperOutput {
    const stop = result.stopReason;
    if (stop !== "completed") {
      const errors: Record<Exclude<typeof stop, "completed">, AgentRunError> = {
        max_turns: {
          failureClass: "budget_exceeded",
          code: "max_turns",
          message: "The run reached its iteration limit",
          retryable: true,
        },
        budget_exceeded: {
          failureClass: "budget_exceeded",
          code: "max_budget",
          message: "The run reached its spend limit",
          retryable: false,
        },
        structured_output_failed: {
          failureClass: "validation_error",
          code: "invalid_output",
          message: "The agent did not produce valid structured output",
          retryable: true,
        },
        error: {
          failureClass: "provider_error",
          code: "runtime_error",
          message: result.errors[0] ?? "The coding runtime reported an error",
          retryable: true,
        },
      };
      throw new RunFailure(errors[stop]);
    }
    const parsed = DEVELOPER_OUTPUT_SCHEMA.safeParse(result.output);
    if (!parsed.success) {
      throw new RunFailure({
        failureClass: "validation_error",
        code: "invalid_output",
        message: "The developer output did not match developer-output.v1",
        retryable: true,
      });
    }
    return parsed.data;
  }

  private async complete(
    run: AgentRunRow,
    task: TaskRecord,
    workspace: WorkspaceRow,
    worktree: TaskWorktree,
    result: CodingRunResult,
    output: DeveloperOutput,
    correlationId: string,
  ): Promise<void> {
    const { db, documents, workspaces } = this.deps;
    const commit = await commitWorktree(
      workspaces.provider,
      workspace.id,
      worktree,
      `atlas(${task.planKey ?? task.id}): ${task.title}\n\nAgent run: ${run.id}\nStatus: ${output.status}`,
    );
    // Secrets must not leave the workspace (Phase 11): scan what this branch changed.
    const secretFindings =
      commit.changedFiles.length > 0
        ? await scanForSecrets(
            workspaces.provider,
            workspace.id,
            REPO_DIR,
            commit.head,
            commit.changedFiles,
          )
        : [];
    const toolCalls = await listToolCalls(db, run.id);
    // Compare the agent's claims with git; differences are recorded, never trusted.
    const claimed = new Set(output.deliverable.changedFiles);
    const actual = new Set(commit.changedFiles);
    const report = {
      taskId: task.id,
      planKey: task.planKey,
      agentRunId: run.id,
      workspaceId: workspace.id,
      branch: worktree.branch,
      baseCommit: worktree.baseCommit,
      commit: commit.commit,
      head: commit.head,
      changedFiles: commit.changedFiles,
      unreportedChanges: commit.changedFiles.filter((f) => !claimed.has(f)),
      /** Possible credentials in changed files (path, line, rule; never the value). */
      secretFindings,
      claimedButUnchanged: output.deliverable.changedFiles.filter((f) => !actual.has(f)),
      toolCalls: {
        total: toolCalls.length,
        denied: toolCalls.filter((c) => c.status === "denied").length,
        failed: toolCalls.filter((c) => c.status === "failed").length,
      },
      runtime: {
        name: this.deps.runtime.name,
        servedModel: result.servedModel,
        turns: result.turns,
        durationMs: result.durationMs,
      },
      output,
    };
    const [stored] = await documents.store(task.projectId, [
      pendingDocument(
        "implementation_report",
        `Implementation report ${task.planKey ?? task.id}`,
        report,
      ),
    ]);
    if (!stored) throw new Error("implementation report was not stored");

    const outcome: AgentRunOutcome =
      output.status === "completed"
        ? "implemented"
        : output.status === "failed"
          ? "blocked"
          : output.status;
    try {
      await db.transaction(async (tx) => {
        await documents.insert(tx, task.projectId, [stored], run.id, this.actor);
        const done = await transitionAgentRun(tx, run.id, ["working"], "completed", {
          endedAt: new Date(),
          outcome,
        });
        if (!done)
          throw new RunFailure({
            failureClass: "cancelled",
            code: "cancelled",
            message: "The run was cancelled",
            retryable: true,
          });
      });
    } catch (error) {
      await documents.discard([stored]);
      throw error;
    }

    const to =
      secretFindings.length > 0
        ? "blocked"
        : output.status === "completed" || output.status === "needs_review"
          ? "in_review"
          : output.status === "blocked"
            ? "blocked"
            : "failed";
    const commitNote = commit.commit ? `commit ${commit.commit.slice(0, 12)}` : "no changes";
    const secretNote =
      secretFindings.length > 0
        ? `; possible secrets committed (${secretFindings
            .slice(0, 5)
            .map((f) => `${f.path}:${String(f.line)} ${f.rule}`)
            .join(", ")}) — remove them and rewrite the branch before review`
        : "";
    await this.deps.tasks.transition(
      task.id,
      {
        to,
        reason: `Developer run ${run.id} finished (${output.status}); ${commitNote} on ${worktree.branch}${secretNote}`,
      },
      { actor: this.actor, correlationId },
    );
    this.deps.logger.info(
      { runId: run.id, taskId: task.id, outcome, commit: commit.commit },
      "developer run completed",
    );
  }

  private async fail(
    run: AgentRunRow,
    task: TaskRecord,
    workspace: WorkspaceRow | null,
    worktree: TaskWorktree | null,
    error: unknown,
    reason: AbortReason | null,
  ): Promise<void> {
    const { db, logger, workspaces } = this.deps;
    let failure: RunFailure;
    if (reason === "cancelled") {
      failure = new RunFailure({
        failureClass: "cancelled",
        code: "cancelled",
        message: "Cancelled by a user",
        retryable: true,
      });
    } else if (reason === "shutdown") {
      failure = new RunFailure({
        failureClass: "interrupted",
        code: "interrupted",
        message: "The run was interrupted by a service shutdown",
        retryable: true,
      });
    } else if (error instanceof RunFailure) {
      failure = error;
    } else if (error instanceof ProviderError) {
      failure = new RunFailure({
        failureClass: error.failureClass,
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      });
    } else if (error instanceof WorkspaceError) {
      failure = new RunFailure({
        failureClass: "workspace_error",
        code: error.code,
        message: error.message,
        retryable: true,
      });
    } else {
      logger.error({ err: error, runId: run.id }, "developer run failed unexpectedly");
      failure = new RunFailure({
        failureClass: "provider_error",
        code: "internal_error",
        message: "The run failed unexpectedly; see server logs",
        retryable: true,
      });
    }

    // Stop anything still running in the container; the worktree itself is kept.
    if (workspace && reason)
      await workspaces.provider.killProcesses(workspace.id).catch(() => undefined);
    const pending =
      workspace && worktree
        ? await worktreeStatus(workspaces.provider, workspace.id, worktree.root).catch(() => [])
        : [];

    const status = failure.error.failureClass === "cancelled" ? "cancelled" : "failed";
    await transitionAgentRun(db, run.id, ACTIVE, status, {
      endedAt: new Date(),
      error: failure.error,
    }).catch((e: unknown) => {
      logger.error({ err: e, runId: run.id }, "failed to record developer run failure");
    });
    const kept =
      pending.length > 0
        ? `; ${String(pending.length)} uncommitted change(s) kept on ${worktree?.branch ?? "the branch"}`
        : "";
    const note = `Developer run ${run.id} ${status}: ${failure.error.message}${kept}`;
    if (failure.taskStatus === "failed") await this.moveTask(task.id, "failed", note);
    else await this.blockTask(task.id, note);
    logger.warn(
      { runId: run.id, taskId: task.id, error: failure.error },
      "developer run did not complete",
    );
  }

  private async blockTask(taskId: string, reason: string): Promise<boolean> {
    return this.moveTask(taskId, "blocked", reason);
  }

  private async moveTask(
    taskId: string,
    to: "blocked" | "failed",
    reason: string,
  ): Promise<boolean> {
    try {
      await this.deps.tasks.transition(
        taskId,
        { to, reason },
        { actor: { type: "system", id: "orchestrator" }, correlationId: `recover:${taskId}` },
      );
      return true;
    } catch (error) {
      this.deps.logger.warn({ err: error, taskId }, "could not update task after developer run");
      return false;
    }
  }

  private async loadExcerpts(task: TaskRecord): Promise<ContextExcerpt[]> {
    const { db, documents } = this.deps;
    const excerpts: ContextExcerpt[] = [];
    let planTask = task;
    if (task.kind === "defect" && task.parentTaskId) {
      // The defect report itself, with reproduction steps and evidence references (ADR-010).
      const [defect] = await db
        .select()
        .from(schema.defects)
        .where(eq(schema.defects.defectTaskId, task.id))
        .limit(1);
      if (defect) {
        excerpts.push({
          title: `Defect report ${defect.id} (${defect.severity})`,
          text: excerpt(
            JSON.stringify(
              {
                title: defect.title,
                testCase: defect.testCaseKey,
                criterion: defect.criterion,
                reproductionSteps: defect.reproductionSteps,
                expected: defect.expected,
                actual: defect.actual,
                evidence: defect.evidence,
                fixAttempts: defect.fixAttempts,
              },
              null,
              1,
            ),
          ),
        });
      }
      planTask = (await getTask(db, task.parentTaskId)) ?? task;
    }
    if (!planTask.sourceDocumentId) return excerpts;
    const planRow = await getDocument(db, planTask.sourceDocumentId);
    if (!planRow) return excerpts;
    const plan = projectPlanContentSchema.parse(await documents.readJson(planRow));
    const reqRow = await getDocument(db, plan.requirementsDocumentId);
    if (reqRow) {
      const { summary, requirements } = requirementsContentSchema.parse(
        await documents.readJson(reqRow),
      );
      excerpts.push({
        title: "Approved requirements",
        text: excerpt(JSON.stringify({ summary, requirements }, null, 1)),
      });
    }
    const entry = plan.plan.tasks.find((t) => t.id === planTask.planKey);
    if (entry)
      excerpts.push({
        title: `Plan entry ${entry.id}`,
        text: excerpt(JSON.stringify(entry, null, 1)),
      });
    // Reports of completed dependency runs on this project (most recent first).
    const reports = await db
      .select({ id: schema.documents.id, title: schema.documents.title })
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.projectId, task.projectId),
          eq(schema.documents.type, "implementation_report"),
        ),
      )
      .orderBy(desc(schema.documents.createdAt))
      .limit(5);
    if (reports.length > 0) {
      excerpts.push({
        title: "Earlier implementation reports in this workspace",
        text: reports.map((r) => `- ${r.title}`).join("\n"),
      });
    }
    const template = await this.deps.factory?.developerContext(task.projectId);
    if (template) excerpts.push(template);
    return excerpts;
  }

  private async recordUsage(run: AgentRunRow, result: CodingRunResult): Promise<void> {
    const estimated = estimateCostUsd(result.servedModel, result.usage);
    await recordModelUsage(this.deps.db, [
      {
        agentRunId: run.id,
        projectId: run.projectId,
        provider: this.deps.runtime.name,
        model: result.servedModel,
        requestedModel: this.deps.config.model,
        purpose: "developer_run",
        succeeded: result.stopReason === "completed",
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cachedTokens: result.usage.cacheReadTokens,
        cacheWriteTokens: result.usage.cacheWriteTokens,
        estimatedCostUsd: estimated ?? result.reportedCostUsd,
        pricingVersion:
          estimated === null && result.reportedCostUsd !== null
            ? "runtime-reported"
            : PRICING_VERSION,
        providerRequestId: null,
        durationMs: result.durationMs,
      },
    ]);
  }
}
