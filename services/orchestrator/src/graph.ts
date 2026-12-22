import { PROJECT_MANAGER_DEFINITION } from "@atlas/agents";
import type { PendingAction, PlanningRunInput, WorkflowPhase } from "@atlas/contracts";
import {
  ensurePendingApproval,
  getProjectTemplate,
  recordAudit,
  recordWorkflowEvent,
  setProjectStatus,
  setProjectTemplate,
  type AtlasDatabase,
} from "@atlas/database";
import { ATTR, withSpan } from "@atlas/observability";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import {
  Annotation,
  END,
  START,
  StateGraph,
  interrupt,
  isGraphInterrupt,
} from "@langchain/langgraph";
import { z } from "zod";

import type { TaskService } from "./tasks/service.js";
import { projectPlanContentSchema } from "./documents.js";
import {
  ExecutionAbortedError,
  executeProjectManagerStep,
  type AbortReason,
  type AgentStepDeps,
  type AgentStepResult,
} from "./agent-step.js";

/**
 * `project-planning` graph (ADR-007):
 *
 *   intake → analyze ─┬─ clarification_needed → await_clarification → analyze
 *                     ├─ failed               → await_retry         → analyze
 *                     └─ plan → request_approval → await_approval ─┬─ approved → finalize → END
 *                                                                  ├─ revision → analyze
 *                                                                  └─ rejected → close_rejected → END
 *
 * State holds ids and small values only; documents live in storage (ARCHITECTURE.md §4.3).
 * Nodes may be re-executed after a resume or restart, so every side effect is idempotent.
 */
export const PlanningState = Annotation.Root({
  projectId: Annotation<string>,
  workflowRunId: Annotation<string>,
  correlationId: Annotation<string>,
  phase: Annotation<WorkflowPhase>,
  input: Annotation<PlanningRunInput>,
  revisionFeedback: Annotation<string | null>,
  analysisCount: Annotation<number>,
  revisions: Annotation<number>,
  lastResult: Annotation<AgentStepResult | null>,
  approvalId: Annotation<string | null>,
  decision: Annotation<"approved" | "rejected" | "revision_requested" | null>,
});

export type PlanningStateValue = typeof PlanningState.State;

export interface GraphDeps extends AgentStepDeps {
  db: AtlasDatabase;
  tasks: TaskService;
  isPauseRequested(workflowRunId: string): Promise<boolean>;
  signalFor(workflowRunId: string): AbortSignal;
  abortReasonFor(workflowRunId: string): AbortReason | undefined;
  /**
   * Project `phase` onto the workflow record (recording `workflow.phase_changed` if it changed).
   * Called at the start of every node, before its side effects, so the timeline cannot show a
   * node's events ahead of the phase change that led to it.
   */
  recordPhase(workflowRunId: string, phase: WorkflowPhase): Promise<void>;
}

/** Resume payloads, validated because they cross the API → graph boundary. */
export const clarificationResumeSchema = z.object({ responseDocumentId: z.uuid() });
export const approvalResumeSchema = z.object({
  decision: z.enum(["approved", "rejected", "revision_requested"]),
  comment: z.string().nullable(),
});
export const retryResumeSchema = z.object({ action: z.literal("retry") });

const SYSTEM = { type: "system", id: "orchestrator" } as const;

function interruptFor<T>(action: PendingAction, schema: z.ZodType<T>): T {
  return schema.parse(interrupt(action));
}

export function buildPlanningGraph(deps: GraphDeps, checkpointer: BaseCheckpointSaver) {
  /**
   * Cooperative pause (ADR-007): honoured at the start of steps that have no other interrupt,
   * so resume values can never be matched to the wrong interrupt.
   */
  async function gate(state: PlanningStateValue): Promise<void> {
    await begin(state);
    if (await deps.isPauseRequested(state.workflowRunId)) {
      interrupt({ type: "paused" } satisfies PendingAction);
    }
  }

  /**
   * Record the phase the previous step produced before this step does anything else. The engine
   * also syncs after each streamed update, but the stream is buffered: the graph may already be
   * running the next step, whose events would otherwise land before the phase change.
   * Idempotent, so re-executed steps record nothing new.
   */
  async function begin(state: PlanningStateValue): Promise<void> {
    await deps.recordPhase(state.workflowRunId, state.phase);
  }

  const intake = async (state: PlanningStateValue) => {
    await gate(state);
    return { phase: "planning" as const };
  };

  const analyze = async (state: PlanningStateValue) => {
    await gate(state);
    const index = state.analysisCount + 1;
    const result = await executeProjectManagerStep(deps, {
      projectId: state.projectId,
      workflowRunId: state.workflowRunId,
      correlationId: state.correlationId,
      stepKey: `analyze:${String(index)}`,
      input: state.input,
      revisionFeedback: state.revisionFeedback,
      signal: deps.signalFor(state.workflowRunId),
      abortReason: () => deps.abortReasonFor(state.workflowRunId),
    });
    const phase: WorkflowPhase =
      result.kind === "clarification_needed"
        ? "clarification"
        : result.kind === "plan"
          ? "approval"
          : "blocked";
    return { analysisCount: index, lastResult: result, phase };
  };

  const awaitClarification = async (state: PlanningStateValue) => {
    await begin(state);
    const result = state.lastResult;
    if (result?.kind !== "clarification_needed") throw new Error("no clarification request");
    const { responseDocumentId } = interruptFor(
      {
        type: "clarification",
        agentRunId: result.agentRunId,
        requestDocumentId: result.requestDocumentId,
      },
      clarificationResumeSchema,
    );
    return {
      phase: "planning" as const,
      input: {
        ...state.input,
        clarificationRounds: [
          ...state.input.clarificationRounds,
          { requestDocumentId: result.requestDocumentId, responseDocumentId },
        ],
      },
    };
  };

  const awaitRetry = async (state: PlanningStateValue) => {
    await begin(state);
    const result = state.lastResult;
    if (result?.kind !== "failed") throw new Error("no failure to retry");
    interruptFor(
      { type: "retry", agentRunId: result.agentRunId, error: result.error },
      retryResumeSchema,
    );
    return { phase: "planning" as const };
  };

  const requestApproval = async (state: PlanningStateValue) => {
    await gate(state);
    const result = state.lastResult;
    if (result?.kind !== "plan") throw new Error("no plan to approve");
    const { approval, created } = await deps.db.transaction(async (tx) => {
      const ensured = await ensurePendingApproval(tx, {
        projectId: state.projectId,
        workflowRunId: state.workflowRunId,
        requestedBy: { type: "agent", id: PROJECT_MANAGER_DEFINITION.key },
        actionType: "plan_approval",
        targetRef: `document:${result.planDocumentId}`,
        context: {
          agentRunId: result.agentRunId,
          requirementsDocumentId: result.requirementsDocumentId,
          planDocumentId: result.planDocumentId,
          revision: state.revisions,
        },
      });
      if (ensured.created) {
        await recordWorkflowEvent(tx, {
          projectId: state.projectId,
          workflowRunId: state.workflowRunId,
          eventType: "approval.requested",
          payload: { approvalId: ensured.approval.id, planDocumentId: result.planDocumentId },
          actor: { type: "agent", id: PROJECT_MANAGER_DEFINITION.key },
          correlationId: state.correlationId,
        });
      }
      return ensured;
    });
    deps.logger.info(
      { workflowRunId: state.workflowRunId, approvalId: approval.id, created },
      "approval requested",
    );
    return { approvalId: approval.id, phase: "approval" as const };
  };

  const awaitApproval = async (state: PlanningStateValue) => {
    await begin(state);
    const result = state.lastResult;
    if (result?.kind !== "plan" || !state.approvalId) throw new Error("no approval pending");
    const { decision, comment } = interruptFor(
      {
        type: "approval",
        approvalId: state.approvalId,
        requirementsDocumentId: result.requirementsDocumentId,
        planDocumentId: result.planDocumentId,
      },
      approvalResumeSchema,
    );
    if (decision !== "revision_requested") return { decision };
    return {
      decision,
      phase: "planning" as const,
      revisions: state.revisions + 1,
      revisionFeedback: comment,
      input: {
        ...state.input,
        revision: {
          approvalId: state.approvalId,
          requirementsDocumentId: result.requirementsDocumentId,
          planDocumentId: result.planDocumentId,
        },
      },
    };
  };

  const finalize = async (state: PlanningStateValue) => {
    await gate(state);
    const result = state.lastResult;
    if (result?.kind !== "plan") throw new Error("no approved plan");
    // Approved plan: the project becomes active, its template is recorded (ADR-015), and its
    // tasks are created, atomically and idempotently (a re-executed step finds the tasks already
    // created). ADR-008.
    const { template } = await deps.documents.readById(
      deps.db,
      result.planDocumentId,
      projectPlanContentSchema,
    );
    const { created, taskIds } = await deps.db.transaction(async (tx) => {
      await setProjectStatus(tx, state.projectId, "active");
      const current = template ? await getProjectTemplate(tx, state.projectId) : null;
      if (template && current?.templateId !== template.templateId) {
        await setProjectTemplate(tx, state.projectId, template);
        await recordAudit(tx, {
          projectId: state.projectId,
          actor: SYSTEM,
          action: "template.selected",
          targetType: "project",
          targetId: state.projectId,
          metadata: {
            templateId: template.templateId,
            templateVersion: template.templateVersion,
            planDocumentId: result.planDocumentId,
          },
          correlationId: state.correlationId,
        });
      }
      const outcome = await deps.tasks.createFromApprovedPlan(tx, {
        projectId: state.projectId,
        workflowRunId: state.workflowRunId,
        planDocumentId: result.planDocumentId,
        correlationId: state.correlationId,
      });
      if (outcome.created > 0) {
        await recordWorkflowEvent(tx, {
          projectId: state.projectId,
          workflowRunId: state.workflowRunId,
          eventType: "tasks.created",
          payload: { count: outcome.created, planDocumentId: result.planDocumentId },
          actor: SYSTEM,
          correlationId: state.correlationId,
        });
      }
      return outcome;
    });
    deps.logger.info(
      { workflowRunId: state.workflowRunId, created, tasks: taskIds.length },
      "plan approved; project active; tasks created",
    );
    return { phase: "completed" as const };
  };

  const closeRejected = async (state: PlanningStateValue) => {
    await begin(state);
    return { phase: "completed" as const };
  };

  /**
   * One span per step (ADR-014). Interrupts (waiting for a human) and cancellations are control
   * flow, not failures.
   */
  const traced =
    <R>(name: string, step: (state: PlanningStateValue) => Promise<R>) =>
    (state: PlanningStateValue): Promise<R> =>
      withSpan(
        `workflow.node ${name}`,
        {
          attributes: {
            [ATTR.projectId]: state.projectId,
            [ATTR.workflowRunId]: state.workflowRunId,
            "atlas.workflow_phase": state.phase,
          },
          isExpected: (error) => isGraphInterrupt(error) || error instanceof ExecutionAbortedError,
        },
        () => step(state),
      );

  return new StateGraph(PlanningState)
    .addNode("intake", traced("intake", intake))
    .addNode("analyze", traced("analyze", analyze))
    .addNode("await_clarification", traced("await_clarification", awaitClarification))
    .addNode("await_retry", traced("await_retry", awaitRetry))
    .addNode("request_approval", traced("request_approval", requestApproval))
    .addNode("await_approval", traced("await_approval", awaitApproval))
    .addNode("finalize", traced("finalize", finalize))
    .addNode("close_rejected", traced("close_rejected", closeRejected))
    .addEdge(START, "intake")
    .addEdge("intake", "analyze")
    .addConditionalEdges(
      "analyze",
      (state) =>
        state.lastResult?.kind === "plan"
          ? "request_approval"
          : state.lastResult?.kind === "clarification_needed"
            ? "await_clarification"
            : "await_retry",
      ["request_approval", "await_clarification", "await_retry"],
    )
    .addEdge("await_clarification", "analyze")
    .addEdge("await_retry", "analyze")
    .addEdge("request_approval", "await_approval")
    .addConditionalEdges(
      "await_approval",
      (state) =>
        state.decision === "approved"
          ? "finalize"
          : state.decision === "rejected"
            ? "close_rejected"
            : "analyze",
      ["finalize", "close_rejected", "analyze"],
    )
    .addEdge("finalize", END)
    .addEdge("close_rejected", END)
    .compile({ checkpointer, name: "project-planning" });
}

export type PlanningGraph = ReturnType<typeof buildPlanningGraph>;
