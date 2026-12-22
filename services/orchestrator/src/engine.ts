import { randomUUID } from "node:crypto";

import { PROJECT_MANAGER_DEFINITION } from "@atlas/agents";
import {
  PROJECT_PLANNING_GRAPH,
  PROJECT_PLANNING_GRAPH_VERSION,
  pendingActionSchema,
  workflowSummarySchema,
  type ActorType,
  type AgentStatus,
  type ApprovalDecision,
  type PendingAction,
  type SubmitClarificationsInput,
  type WorkflowEventType,
  type WorkflowPhase,
  type WorkflowRun,
  type WorkflowRunStatus,
  type WorkflowSummary,
} from "@atlas/contracts";
import {
  ACTIVE_WORKFLOW_STATUS_LIST,
  createWorkflowRun,
  decideApproval,
  getAgentRun,
  getApproval,
  getPgErrorDetails,
  getWorkflowRun,
  listWorkflowRunsByStatus,
  lockProject,
  recordAudit,
  recordWorkflowEvent,
  transitionAgentRun,
  updateWorkflowRun,
  type Actor,
  type DbExecutor,
  type WorkflowRunRow,
} from "@atlas/database";
import {
  ATTR,
  COMPONENTS,
  activeTraceIds,
  activeTraceparent,
  atlasMetrics,
  linkTo,
  withSpan,
} from "@atlas/observability";
import { Command } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";

import { ExecutionAbortedError, type AbortReason, type AgentStepDeps } from "./agent-step.js";
import { budgetExceededMessage, projectBudget } from "./budget.js";
import {
  clarificationRequestContentSchema,
  pendingDocument,
  type DocumentStore,
} from "./documents.js";
import { toWorkflowDto } from "./dto.js";
import { buildPlanningGraph, type PlanningGraph, type PlanningStateValue } from "./graph.js";
import type { TaskService } from "./tasks/service.js";

/** Client-facing command failure; the API maps `code` to an HTTP status. */
export class WorkflowCommandError extends Error {
  override readonly name = "WorkflowCommandError";
  constructor(
    readonly code: "not_found" | "conflict" | "validation_error" | "budget_exceeded",
    message: string,
    readonly issues?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

export interface RequestContext {
  actor: Actor;
  correlationId: string;
}

export interface EngineDeps extends AgentStepDeps {
  documents: DocumentStore;
  checkpointer: BaseCheckpointSaver;
  tasks: TaskService;
}

const ACTIVE_AGENT: readonly AgentStatus[] = [
  "queued",
  "starting",
  "thinking",
  "planning",
  "working",
  "testing",
  "reviewing",
  "waiting",
  "blocked",
];

const SYSTEM_ACTOR: Actor = { type: "system", id: "orchestrator" };

type ResumeInput = Parameters<PlanningGraph["stream"]>[0];

/** A LangGraph resume command typed for this graph (resume values are validated in the nodes). */
function resumeWith(value: Record<string, unknown>): ResumeInput {
  return new Command({ resume: value }) as unknown as ResumeInput;
}

/**
 * Runs `project-planning` workflows in-process with a PostgreSQL checkpointer (ADR-007).
 *
 * - Commands validate against the persisted workflow mirror and use guarded status updates, so
 *   duplicate or concurrent requests fail with `conflict` instead of resuming twice.
 * - Executions of one workflow are serialised.
 * - After each step the mirror (`workflow_runs`) is synced from the checkpointed state and
 *   timeline events are recorded. Each node also records the phase it enters before its own
 *   side effects (`recordPhase`), because the stream is buffered and the next node may already
 *   be running; both paths share the row lock, so phase events are ordered and never doubled.
 */
export class WorkflowEngine {
  private readonly graph: PlanningGraph;
  private readonly executions = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  private readonly chains = new Map<string, Promise<void>>();
  private shuttingDown = false;

  constructor(private readonly deps: EngineDeps) {
    this.graph = buildPlanningGraph(
      {
        ...deps,
        isPauseRequested: async (id) =>
          (await getWorkflowRun(deps.db, id))?.pauseRequested ?? false,
        signalFor: (id) =>
          this.executions.get(id)?.controller.signal ?? new AbortController().signal,
        abortReasonFor: (id) => {
          const reason: unknown = this.executions.get(id)?.controller.signal.reason;
          return reason === "cancelled" || reason === "shutdown" ? reason : undefined;
        },
        recordPhase: (id, phase) => this.recordPhase(id, phase),
      },
      deps.checkpointer,
    );
  }

  /** Workflow segments executing in this process (heartbeat details). */
  activeExecutions(): number {
    return this.executions.size;
  }

  // ------------------------------------------------------------------ commands

  async start(projectId: string, brief: string, ctx: RequestContext): Promise<WorkflowRun> {
    const budget = await projectBudget(this.deps.db, projectId, this.deps.config.projectBudgetUsd);
    if (budget.exhausted) {
      atlasMetrics().budgetStop("project", COMPONENTS.workflowEngine);
      throw new WorkflowCommandError("budget_exceeded", budgetExceededMessage(budget));
    }

    const workflowRunId = randomUUID();
    const briefDoc = pendingDocument("brief", "Website brief", { brief });
    const stored = await this.deps.documents.store(projectId, [briefDoc]);
    let row: WorkflowRunRow;
    try {
      row = await this.deps.db.transaction(async (tx) => {
        if (!(await lockProject(tx, projectId))) {
          throw new WorkflowCommandError("not_found", "Project not found");
        }
        await this.deps.documents.insert(tx, projectId, stored, null, ctx.actor);
        const created = await createWorkflowRun(tx, {
          id: workflowRunId,
          projectId,
          graphName: PROJECT_PLANNING_GRAPH,
          graphVersion: PROJECT_PLANNING_GRAPH_VERSION,
          threadId: workflowRunId,
          correlationId: ctx.correlationId,
          traceparent: activeTraceparent(),
          summary: { briefDocumentId: briefDoc.id, clarificationRounds: 0, revisions: 0 },
        });
        await this.event(
          tx,
          created,
          "workflow.started",
          { briefDocumentId: briefDoc.id },
          ctx.actor,
        );
        await recordAudit(tx, {
          projectId,
          actor: ctx.actor,
          action: "workflow.started",
          targetType: "workflow_run",
          targetId: created.id,
          metadata: { briefDocumentId: briefDoc.id },
          correlationId: ctx.correlationId,
        });
        return created;
      });
    } catch (error) {
      await this.deps.documents.discard(stored);
      if (getPgErrorDetails(error)?.constraint === "workflow_runs_one_active_per_project_idx") {
        throw new WorkflowCommandError(
          "conflict",
          "A planning workflow is already active for this project",
        );
      }
      throw error;
    }

    const initial: PlanningStateValue = {
      projectId,
      workflowRunId,
      correlationId: ctx.correlationId,
      phase: "intake",
      input: { briefDocumentId: briefDoc.id, clarificationRounds: [] },
      revisionFeedback: null,
      analysisCount: 0,
      revisions: 0,
      lastResult: null,
      approvalId: null,
      decision: null,
    };
    this.schedule(workflowRunId, initial);
    return toWorkflowDto(row);
  }

  async submitClarifications(
    workflowRunId: string,
    input: SubmitClarificationsInput,
    ctx: RequestContext,
  ): Promise<WorkflowRun> {
    const workflow = await this.requireWorkflow(workflowRunId);
    const pending = this.pendingOf(workflow);
    if (workflow.status !== "waiting" || pending?.type !== "clarification") {
      throw new WorkflowCommandError(
        "conflict",
        "This workflow is not waiting for clarification answers",
      );
    }

    const request = await this.deps.documents.readById(
      this.deps.db,
      pending.requestDocumentId,
      clarificationRequestContentSchema,
    );
    const known = new Set(request.clarification.questions.map((q) => q.id));
    const issues = input.answers
      .filter((a) => !known.has(a.questionId))
      .map((a) => ({
        path: "body.answers.questionId",
        message: `unknown question "${a.questionId}"`,
      }));
    if (issues.length > 0) {
      throw new WorkflowCommandError(
        "validation_error",
        "Answers reference unknown questions",
        issues,
      );
    }
    if (new Set(input.answers.map((a) => a.questionId)).size !== input.answers.length) {
      throw new WorkflowCommandError("validation_error", "A question is answered more than once");
    }

    const response = pendingDocument("clarification_response", "Clarification answers", {
      requestDocumentId: pending.requestDocumentId,
      answers: input.answers,
    });
    const stored = await this.deps.documents.store(workflow.projectId, [response]);
    let updated: WorkflowRunRow;
    try {
      updated = await this.deps.db.transaction(async (tx) => {
        const result = await this.claimForResume(tx, workflow, "waiting", "clarification");
        await lockProject(tx, workflow.projectId);
        await this.deps.documents.insert(tx, workflow.projectId, stored, null, ctx.actor);
        await this.event(
          tx,
          result,
          "clarification.answered",
          {
            requestDocumentId: pending.requestDocumentId,
            responseDocumentId: response.id,
            answered: input.answers.length,
          },
          ctx.actor,
          ctx.correlationId,
        );
        await recordAudit(tx, {
          projectId: workflow.projectId,
          actor: ctx.actor,
          action: "clarifications.submitted",
          targetType: "workflow_run",
          targetId: workflow.id,
          metadata: { responseDocumentId: response.id },
          correlationId: ctx.correlationId,
        });
        return result;
      });
    } catch (error) {
      await this.deps.documents.discard(stored);
      throw error;
    }

    this.schedule(workflow.id, resumeWith({ responseDocumentId: response.id }));
    return toWorkflowDto(updated);
  }

  async decide(
    approvalId: string,
    decision: ApprovalDecision,
    comment: string | null,
    ctx: RequestContext,
  ): Promise<WorkflowRun> {
    const approval = await getApproval(this.deps.db, approvalId);
    if (!approval?.workflowRunId) throw new WorkflowCommandError("not_found", "Approval not found");
    const workflow = await this.requireWorkflow(approval.workflowRunId);

    const status = (
      { approve: "approved", reject: "rejected", request_revision: "revision_requested" } as const
    )[decision];
    const updated = await this.deps.db.transaction(async (tx) => {
      const decided = await decideApproval(tx, approvalId, {
        status,
        note: comment,
        reviewer: ctx.actor,
      });
      if (!decided)
        throw new WorkflowCommandError("conflict", `Approval is already ${approval.status}`);
      const current = await getWorkflowRun(tx, workflow.id, { forUpdate: true });
      const pending = current ? this.pendingOf(current) : null;
      if (
        current?.status !== "waiting" ||
        pending?.type !== "approval" ||
        pending.approvalId !== approvalId
      ) {
        throw new WorkflowCommandError("conflict", "The workflow is not waiting for this approval");
      }
      const result = await this.claimForResume(tx, current, "waiting", "approval");
      await this.event(
        tx,
        result,
        `approval.${status}`,
        { approvalId, comment },
        ctx.actor,
        ctx.correlationId,
      );
      await recordAudit(tx, {
        projectId: workflow.projectId,
        actor: ctx.actor,
        action: `plan.${status}`,
        targetType: "approval",
        targetId: approvalId,
        metadata: { workflowRunId: workflow.id, targetRef: approval.targetRef },
        correlationId: ctx.correlationId,
      });
      return result;
    });

    this.schedule(workflow.id, resumeWith({ decision: status, comment }));
    return toWorkflowDto(updated);
  }

  async retry(workflowRunId: string, ctx: RequestContext): Promise<WorkflowRun> {
    const workflow = await this.requireWorkflow(workflowRunId);
    const updated = await this.deps.db.transaction(async (tx) => {
      const result = await this.claimForResume(tx, workflow, "waiting", "retry");
      await this.event(
        tx,
        result,
        "workflow.resumed",
        { reason: "retry" },
        ctx.actor,
        ctx.correlationId,
      );
      return result;
    });
    this.schedule(workflow.id, resumeWith({ action: "retry" }));
    return toWorkflowDto(updated);
  }

  async pause(workflowRunId: string, ctx: RequestContext): Promise<WorkflowRun> {
    const workflow = await this.requireWorkflow(workflowRunId);
    if (workflow.status !== "running") {
      throw new WorkflowCommandError(
        "conflict",
        workflow.status === "waiting"
          ? "The workflow is already waiting for input"
          : `Cannot pause a ${workflow.status} workflow`,
      );
    }
    const updated = await this.deps.db.transaction(async (tx) => {
      const result = await updateWorkflowRun(tx, workflow.id, ["running"], {
        pauseRequested: true,
      });
      if (!result) throw new WorkflowCommandError("conflict", "The workflow is no longer running");
      await this.event(
        tx,
        result.after,
        "workflow.pause_requested",
        {},
        ctx.actor,
        ctx.correlationId,
      );
      return result.after;
    });
    return toWorkflowDto(updated);
  }

  async resume(workflowRunId: string, ctx: RequestContext): Promise<WorkflowRun> {
    const workflow = await this.requireWorkflow(workflowRunId);
    if (workflow.status === "running" && workflow.pauseRequested) {
      // Pause not yet reached: withdraw the request.
      const result = await updateWorkflowRun(this.deps.db, workflow.id, ["running"], {
        pauseRequested: false,
      });
      if (!result) throw new WorkflowCommandError("conflict", "The workflow changed; try again");
      return toWorkflowDto(result.after);
    }
    const updated = await this.deps.db.transaction(async (tx) => {
      const result = await this.claimForResume(tx, workflow, "paused", "paused");
      await this.event(
        tx,
        result,
        "workflow.resumed",
        { reason: "resume" },
        ctx.actor,
        ctx.correlationId,
      );
      return result;
    });
    this.schedule(workflow.id, resumeWith({ type: "continue" }));
    return toWorkflowDto(updated);
  }

  async cancel(workflowRunId: string, ctx: RequestContext): Promise<WorkflowRun> {
    const workflow = await this.requireWorkflow(workflowRunId);
    const updated = await this.deps.db.transaction(async (tx) => {
      const result = await updateWorkflowRun(tx, workflow.id, ACTIVE_WORKFLOW_STATUS_LIST, {
        status: "cancelled",
        pendingAction: null,
        pauseRequested: false,
        endedAt: new Date(),
      });
      if (!result)
        throw new WorkflowCommandError("conflict", `Workflow is already ${workflow.status}`);

      const pending = this.pendingOf(result.before);
      if (pending?.type === "approval") {
        await decideApproval(tx, pending.approvalId, {
          status: "cancelled",
          note: "Workflow cancelled",
          reviewer: ctx.actor,
        });
      }
      const latestRunId = this.summaryOf(result.before).latestAgentRunId;
      if (latestRunId) {
        const run = await getAgentRun(tx, latestRunId);
        if (run && ACTIVE_AGENT.includes(run.status)) {
          await transitionAgentRun(tx, run.id, ACTIVE_AGENT, "cancelled", {
            endedAt: new Date(),
            error: {
              failureClass: "cancelled",
              code: "cancelled",
              message: "Workflow cancelled",
              retryable: true,
            },
          });
        }
      }
      await this.event(tx, result.after, "workflow.cancelled", {}, ctx.actor, ctx.correlationId);
      await recordAudit(tx, {
        projectId: workflow.projectId,
        actor: ctx.actor,
        action: "workflow.cancelled",
        targetType: "workflow_run",
        targetId: workflow.id,
        correlationId: ctx.correlationId,
      });
      return result.after;
    });
    this.executions.get(workflow.id)?.controller.abort("cancelled" satisfies AbortReason);
    return toWorkflowDto(updated);
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * Resume workflows that were mid-step when the previous process stopped. Waiting and paused
   * workflows need no action: their state is in the checkpointer.
   */
  async recover(): Promise<string[]> {
    const running = await listWorkflowRunsByStatus(this.deps.db, ["running"]);
    for (const workflow of running) {
      await recordWorkflowEvent(this.deps.db, {
        projectId: workflow.projectId,
        workflowRunId: workflow.id,
        eventType: "workflow.recovered",
        actor: SYSTEM_ACTOR,
        correlationId: workflow.correlationId,
      });
      this.deps.logger.warn({ workflowRunId: workflow.id }, "recovering workflow after restart");
      this.schedule(workflow.id, null);
    }
    return running.map((w) => w.id);
  }

  /** Abort in-flight steps; workflows stay `running` and are recovered on the next start. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const { controller } of this.executions.values()) {
      controller.abort("shutdown" satisfies AbortReason);
    }
    await this.waitForIdle();
  }

  async waitForIdle(): Promise<void> {
    while (this.chains.size > 0) {
      await Promise.allSettled([...this.chains.values()]);
    }
  }

  // ------------------------------------------------------------------ execution

  /** Queue an execution segment; segments of one workflow never overlap. */
  private schedule(workflowRunId: string, input: ResumeInput): void {
    if (this.shuttingDown) return;
    const previous = this.chains.get(workflowRunId) ?? Promise.resolve();
    const next = previous
      .then(() => this.execute(workflowRunId, input))
      .catch((error: unknown) => {
        this.deps.logger.error({ err: error, workflowRunId }, "workflow execution crashed");
      })
      .finally(() => {
        if (this.chains.get(workflowRunId) === next) this.chains.delete(workflowRunId);
      });
    this.chains.set(workflowRunId, next);
  }

  private async execute(workflowRunId: string, input: ResumeInput): Promise<void> {
    if (this.shuttingDown) return;
    const workflow = await getWorkflowRun(this.deps.db, workflowRunId);
    if (workflow?.status !== "running") return;

    const controller = new AbortController();
    // One span per execution segment: a child of the request that resumed the workflow (if any),
    // linked to the trace of the request that started it (ADR-014).
    const origin = workflow.traceparent;
    const current = activeTraceIds();
    const done = withSpan(
      `workflow.segment ${workflow.graphName}`,
      {
        attributes: {
          [ATTR.projectId]: workflow.projectId,
          [ATTR.workflowRunId]: workflow.id,
          [ATTR.correlationId]: workflow.correlationId ?? undefined,
          [ATTR.component]: COMPONENTS.workflowEngine,
        },
        root: current === null,
        links: current && origin?.includes(current.traceId) ? [] : linkTo(origin),
      },
      () => this.runSegment(workflowRunId, workflow.threadId, input, controller),
    );
    this.executions.set(workflowRunId, { controller, done });
    try {
      await done;
    } finally {
      this.executions.delete(workflowRunId);
    }
  }

  private async runSegment(
    workflowRunId: string,
    threadId: string,
    input: ResumeInput,
    controller: AbortController,
  ): Promise<void> {
    try {
      const stream = await this.graph.stream(input, {
        configurable: { thread_id: threadId },
        recursionLimit: 100,
        streamMode: "updates" as const,
        // Persist each step's checkpoint before the next step starts, so a crash never loses
        // a completed step and `getState()` is never behind the stream (ADR-007).
        durability: "sync" as const,
      });
      for await (const _update of stream) {
        await this.sync(workflowRunId, { final: false });
      }
      await this.sync(workflowRunId, { final: true });
    } catch (error) {
      if (error instanceof ExecutionAbortedError || controller.signal.aborted) {
        this.deps.logger.info(
          { workflowRunId, reason: controller.signal.reason as unknown },
          "workflow execution stopped",
        );
        return;
      }
      this.deps.logger.error({ err: error, workflowRunId }, "workflow execution failed");
      await this.failWorkflow(workflowRunId, error);
    }
  }

  /**
   * Project the checkpointed graph state onto the `workflow_runs` mirror and record events.
   * Mid-stream syncs (`final: false`) only refresh phase and summary; waiting/paused/completed
   * are decided once the execution segment has ended.
   */
  private async sync(workflowRunId: string, options: { final: boolean }): Promise<void> {
    const workflow = await getWorkflowRun(this.deps.db, workflowRunId);
    if (!workflow || !ACTIVE_WORKFLOW_STATUS_LIST.includes(workflow.status)) return;
    await this.deps.db.transaction(async (tx) => {
      // Read the checkpoint only after locking the row: node-start phase updates (graph.ts
      // `begin`) take the same lock, so a stale snapshot can never move the phase backwards.
      if (!(await getWorkflowRun(tx, workflowRunId, { forUpdate: true }))) return;
      const snapshot = await this.graph.getState({
        configurable: { thread_id: workflow.threadId },
      });
      const values = snapshot.values as Partial<PlanningStateValue>;
      const interrupts = snapshot.tasks.flatMap((task) => task.interrupts);
      const pendingParse = interrupts[0]
        ? pendingActionSchema.safeParse(interrupts[0].value)
        : null;
      const pending = pendingParse?.success ? pendingParse.data : null;

      let status: WorkflowRunStatus = "running";
      if (options.final) {
        if (pending) status = pending.type === "paused" ? "paused" : "waiting";
        else if (snapshot.next.length === 0) status = "completed";
      }

      const outcome =
        status === "completed" ? (values.decision === "approved" ? "approved" : "rejected") : null;
      const summary = this.summaryFromState(values);
      const result = await updateWorkflowRun(tx, workflowRunId, ACTIVE_WORKFLOW_STATUS_LIST, {
        status,
        currentPhase: values.phase ?? workflow.currentPhase,
        pendingAction: options.final ? pending : null,
        summary,
        ...(status === "paused" ? { pauseRequested: false } : {}),
        ...(status === "completed" ? { outcome, endedAt: new Date() } : {}),
      });
      if (!result) return;
      const { before, after } = result;
      if (before.currentPhase !== after.currentPhase) {
        await this.event(tx, after, "workflow.phase_changed", {
          from: before.currentPhase,
          to: after.currentPhase,
        });
      }
      const beforePending = JSON.stringify(before.pendingAction ?? null);
      const afterPending = JSON.stringify(after.pendingAction ?? null);
      if (after.status === "waiting" && beforePending !== afterPending) {
        await this.event(tx, after, "workflow.waiting", { pendingAction: pending });
      }
      if (after.status === "paused" && before.status !== "paused") {
        await this.event(tx, after, "workflow.paused", {});
      }
      if (after.status === "completed" && before.status !== "completed") {
        await this.event(tx, after, "workflow.completed", { outcome });
        await recordAudit(tx, {
          projectId: after.projectId,
          actor: SYSTEM_ACTOR,
          action: "workflow.completed",
          targetType: "workflow_run",
          targetId: after.id,
          metadata: { outcome },
          correlationId: after.correlationId,
        });
      }
    });
  }

  /** Node-start phase projection (see `GraphDeps.recordPhase`). */
  private async recordPhase(workflowRunId: string, phase: WorkflowPhase): Promise<void> {
    await this.deps.db.transaction(async (tx) => {
      const result = await updateWorkflowRun(tx, workflowRunId, ACTIVE_WORKFLOW_STATUS_LIST, {
        currentPhase: phase,
      });
      if (result && result.before.currentPhase !== result.after.currentPhase) {
        await this.event(tx, result.after, "workflow.phase_changed", {
          from: result.before.currentPhase,
          to: result.after.currentPhase,
        });
      }
    });
  }

  private async failWorkflow(workflowRunId: string, error: unknown): Promise<void> {
    await this.deps.db.transaction(async (tx) => {
      const result = await updateWorkflowRun(tx, workflowRunId, ACTIVE_WORKFLOW_STATUS_LIST, {
        status: "failed",
        pendingAction: null,
        endedAt: new Date(),
        error: {
          code: "execution_error",
          message: "The workflow failed unexpectedly; see server logs",
          retryable: false,
        },
      });
      if (result) {
        await this.event(tx, result.after, "workflow.failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    });
  }

  // ------------------------------------------------------------------ helpers

  private async requireWorkflow(id: string): Promise<WorkflowRunRow> {
    const workflow = await getWorkflowRun(this.deps.db, id);
    if (!workflow) throw new WorkflowCommandError("not_found", "Workflow not found");
    return workflow;
  }

  private pendingOf(workflow: WorkflowRunRow): PendingAction | null {
    if (!workflow.pendingAction) return null;
    const parsed = pendingActionSchema.safeParse(workflow.pendingAction);
    return parsed.success ? parsed.data : null;
  }

  private summaryOf(workflow: WorkflowRunRow): Partial<WorkflowSummary> {
    const parsed = workflowSummarySchema.partial().safeParse(workflow.summary);
    return parsed.success ? parsed.data : {};
  }

  /**
   * Move a waiting/paused workflow back to `running` if it is waiting for `pendingType`.
   * The guarded update is what makes duplicate resume requests fail with `conflict`.
   */
  private async claimForResume(
    tx: DbExecutor,
    workflow: WorkflowRunRow,
    fromStatus: "waiting" | "paused",
    pendingType: PendingAction["type"],
  ): Promise<WorkflowRunRow> {
    const current = await getWorkflowRun(tx, workflow.id, { forUpdate: true });
    const pending = current ? this.pendingOf(current) : null;
    if (current?.status !== fromStatus || pending?.type !== pendingType) {
      throw new WorkflowCommandError(
        "conflict",
        `The workflow is not ${fromStatus === "paused" ? "paused" : `waiting for ${pendingType}`}`,
      );
    }
    const result = await updateWorkflowRun(tx, workflow.id, [fromStatus], {
      status: "running",
      pendingAction: null,
    });
    if (!result) throw new WorkflowCommandError("conflict", "The workflow changed; try again");
    return result.after;
  }

  private summaryFromState(values: Partial<PlanningStateValue>): WorkflowSummary {
    const last = values.lastResult;
    return {
      briefDocumentId: values.input?.briefDocumentId ?? null,
      latestAgentRunId: last?.agentRunId ?? null,
      requirementsDocumentId: last?.kind === "plan" ? last.requirementsDocumentId : null,
      planDocumentId: last?.kind === "plan" ? last.planDocumentId : null,
      approvalId: values.approvalId ?? null,
      clarificationRounds: values.input?.clarificationRounds.length ?? 0,
      revisions: values.revisions ?? 0,
    };
  }

  private async event(
    tx: DbExecutor,
    workflow: WorkflowRunRow,
    eventType: WorkflowEventType,
    payload: Record<string, unknown>,
    actor: { type: ActorType; id: string } = SYSTEM_ACTOR,
    correlationId?: string,
  ): Promise<void> {
    await recordWorkflowEvent(tx, {
      projectId: workflow.projectId,
      workflowRunId: workflow.id,
      eventType,
      payload,
      actor,
      correlationId: correlationId ?? workflow.correlationId,
    });
  }

  /** Exposed for the API's agent registration check. */
  static readonly agentKey = PROJECT_MANAGER_DEFINITION.key;
}
