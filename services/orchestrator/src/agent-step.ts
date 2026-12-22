import {
  estimateCostUsd,
  PRICING_VERSION,
  type Effort,
  type ModelProvider,
} from "@atlas/agent-runtime";
import {
  PROJECT_MANAGER_DEFINITION,
  runProjectManager,
  type TemplateOption,
  type ClarificationRound,
  type ModelCallRecord,
  type ProjectManagerPromptInput,
  type ValidatedProjectManagerOutput,
} from "@atlas/agents";
import type { AgentRunError, AgentStatus, PlanningRunInput } from "@atlas/contracts";
import {
  createAgentRun,
  getDocumentsByIds,
  listDocumentsForRuns,
  listStepAttempts,
  lockProject,
  recordModelUsage,
  transitionAgentRun,
  type AgentRunRow,
  type AtlasDatabase,
} from "@atlas/database";
import {
  ATTR,
  COMPONENTS,
  INSTANCE_ID,
  SpanStatusCode,
  activeTraceIds,
  atlasMetrics,
  trace,
  withSpan,
} from "@atlas/observability";

import { budgetExceededMessage, projectBudget } from "./budget.js";
import type { TemplateSource } from "./factory/source.js";
import {
  briefContentSchema,
  clarificationRequestContentSchema,
  clarificationResponseContentSchema,
  pendingDocument,
  projectPlanContentSchema,
  requirementsContentSchema,
  type DocumentStore,
  type PendingDocument,
} from "./documents.js";

export interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface AgentConfig {
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  runTimeoutMs: number;
  projectBudgetUsd: number;
}

export interface AgentStepDeps {
  db: AtlasDatabase;
  documents: DocumentStore;
  provider: ModelProvider;
  agentId: string;
  config: AgentConfig;
  logger: Logger;
  /** Website templates the plan chooses from (ADR-015); without it plans carry no template. */
  templates?: TemplateSource;
}

/** Approved templates buildable in the workspace, as offered to the Project Manager. */
export function offeredTemplates(source: TemplateSource | undefined): TemplateOption[] | undefined {
  if (!source) return undefined;
  return source.catalog.selectable(source.environment).map(({ manifest }) => ({
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    stack: manifest.stack,
    capabilities: [...manifest.capabilities],
    suitableFor: manifest.suitableFor,
    notSuitableFor: manifest.notSuitableFor,
  }));
}

export type AbortReason = "cancelled" | "shutdown";

/** Thrown when execution stops because the workflow was cancelled or the service is stopping. */
export class ExecutionAbortedError extends Error {
  override readonly name = "ExecutionAbortedError";
  constructor(readonly reason: AbortReason) {
    super(`execution aborted: ${reason}`);
  }
}

export type AgentStepResult =
  | { kind: "clarification_needed"; agentRunId: string; requestDocumentId: string }
  | { kind: "plan"; agentRunId: string; requirementsDocumentId: string; planDocumentId: string }
  | { kind: "failed"; agentRunId: string | null; error: AgentRunError };

export interface AgentStepInput {
  projectId: string;
  workflowRunId: string;
  correlationId: string;
  /** Idempotency key, unique per workflow (e.g. `analyze:2`). */
  stepKey: string;
  input: PlanningRunInput;
  /** Reviewer feedback when revising; stored on the approval, passed through here. */
  revisionFeedback: string | null;
  signal: AbortSignal;
  abortReason: () => AbortReason | undefined;
}

const ACTIVE: readonly AgentStatus[] = [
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

const AGENT_ACTOR = { type: "agent", id: PROJECT_MANAGER_DEFINITION.key } as const;

/**
 * Execute the Project Manager for one workflow step, idempotently (ADR-007):
 * - a completed attempt for this step is reused (no second model call);
 * - a failed attempt is returned as-is;
 * - an attempt interrupted by a crash or shutdown is retried as attempt + 1.
 *
 * Throws `ExecutionAbortedError` on cancel/shutdown so the graph does not checkpoint the step.
 */
export function executeProjectManagerStep(
  deps: AgentStepDeps,
  step: AgentStepInput,
): Promise<AgentStepResult> {
  const started = performance.now();
  return withSpan(
    "agent.run project-manager",
    {
      attributes: {
        [ATTR.agentKey]: PROJECT_MANAGER_DEFINITION.key,
        [ATTR.projectId]: step.projectId,
        [ATTR.workflowRunId]: step.workflowRunId,
        [ATTR.correlationId]: step.correlationId,
        "atlas.workflow_step": step.stepKey,
      },
      isExpected: (error) => error instanceof ExecutionAbortedError,
    },
    async (span) => {
      const result = await runProjectManagerStep(deps, step);
      span.setAttribute(ATTR.outcome, result.kind);
      if (result.kind === "failed") {
        span.setStatus({ code: SpanStatusCode.ERROR, message: result.error.message });
        span.setAttribute("atlas.failure_class", result.error.failureClass);
      }
      if (result.agentRunId !== null)
        atlasMetrics().agentRun(
          PROJECT_MANAGER_DEFINITION.key,
          result.kind === "failed" ? "failed" : "completed",
          Math.round(performance.now() - started),
        );
      return result;
    },
  );
}

async function runProjectManagerStep(
  deps: AgentStepDeps,
  step: AgentStepInput,
): Promise<AgentStepResult> {
  const { db, logger } = deps;
  const [latest] = await listStepAttempts(db, step.workflowRunId, step.stepKey);
  let attempt = 1;

  if (latest) {
    if (latest.status === "completed") return resultFromCompletedRun(deps, latest);
    if (ACTIVE.includes(latest.status)) {
      // Left active by an earlier execution of this process; treat as interrupted.
      await transitionAgentRun(db, latest.id, ACTIVE, "failed", {
        endedAt: new Date(),
        error: interruptedError(),
      });
      attempt = latest.attempt + 1;
    } else if (latest.error?.failureClass === "interrupted") {
      attempt = latest.attempt + 1;
    } else {
      return {
        kind: "failed",
        agentRunId: latest.id,
        error: (latest.error as AgentRunError | null) ?? interruptedError(),
      };
    }
  }

  const budget = await projectBudget(db, step.projectId, deps.config.projectBudgetUsd);
  if (budget.exhausted) {
    atlasMetrics().budgetStop("project", COMPONENTS.workflowEngine);
    return {
      kind: "failed",
      agentRunId: null,
      error: {
        failureClass: "budget_exceeded",
        code: "budget_exceeded",
        message: budgetExceededMessage(budget),
        retryable: true,
      },
    };
  }

  const run = await createAgentRun(db, {
    agentId: deps.agentId,
    projectId: step.projectId,
    provider: deps.provider.name,
    model: deps.config.model,
    promptVersion: PROJECT_MANAGER_DEFINITION.promptVersion,
    correlationId: step.correlationId,
    input: step.input,
    workflowRunId: step.workflowRunId,
    workflowStep: step.stepKey,
    attempt,
    traceId: activeTraceIds()?.traceId ?? null,
    instanceId: INSTANCE_ID,
  });
  trace.getActiveSpan()?.setAttribute(ATTR.agentRunId, run.id);
  logger.info(
    { runId: run.id, workflowRunId: step.workflowRunId, step: step.stepKey, attempt },
    "agent step started",
  );

  const timeout = AbortSignal.timeout(deps.config.runTimeoutMs);
  const signal = AbortSignal.any([step.signal, timeout]);
  let calls: ModelCallRecord[] = [];

  try {
    if (
      !(await transitionAgentRun(db, run.id, ["queued"], "starting", { startedAt: new Date() }))
    ) {
      throw new ExecutionAbortedError(step.abortReason() ?? "cancelled");
    }
    const promptInput = await loadPromptInput(deps, step);
    await transitionAgentRun(db, run.id, ["starting"], "thinking");

    const result = await runProjectManager(promptInput, {
      provider: deps.provider,
      model: deps.config.model,
      effort: deps.config.effort,
      maxOutputTokens: deps.config.maxOutputTokens,
      signal,
    });
    calls = result.calls;

    const reason = step.abortReason();
    if (reason) {
      await finishAborted(deps, run.id, reason);
      throw new ExecutionAbortedError(reason);
    }
    if (!result.ok) {
      const error =
        result.error.failureClass === "cancelled" && timeout.aborted
          ? {
              failureClass: "timeout" as const,
              code: "run_timeout",
              message: `The run exceeded ${String(Math.round(deps.config.runTimeoutMs / 1000))} seconds`,
              retryable: true,
            }
          : result.error;
      await transitionAgentRun(db, run.id, ACTIVE, "failed", { endedAt: new Date(), error });
      return { kind: "failed", agentRunId: run.id, error };
    }

    await transitionAgentRun(db, run.id, ["thinking"], "working");
    return await completeRun(deps, run, result.output);
  } catch (error) {
    if (error instanceof ExecutionAbortedError) throw error;
    const reason = step.abortReason();
    if (reason) {
      await finishAborted(deps, run.id, reason);
      throw new ExecutionAbortedError(reason);
    }
    logger.error({ err: error, runId: run.id }, "agent step failed unexpectedly");
    const failure: AgentRunError = {
      failureClass: "provider_error",
      code: "internal_error",
      message: "The run failed unexpectedly; see server logs",
      retryable: true,
    };
    await transitionAgentRun(db, run.id, ACTIVE, "failed", { endedAt: new Date(), error: failure });
    return { kind: "failed", agentRunId: run.id, error: failure };
  } finally {
    await recordUsage(deps, run, calls).catch((error: unknown) => {
      logger.error({ err: error, runId: run.id }, "failed to record model usage");
    });
  }
}

function interruptedError(): AgentRunError {
  return {
    failureClass: "interrupted",
    code: "interrupted",
    message: "The run was interrupted by a service restart and will be retried",
    retryable: true,
  };
}

async function finishAborted(
  deps: AgentStepDeps,
  runId: string,
  reason: AbortReason,
): Promise<void> {
  await transitionAgentRun(
    deps.db,
    runId,
    ACTIVE,
    reason === "cancelled" ? "cancelled" : "failed",
    {
      endedAt: new Date(),
      error:
        reason === "cancelled"
          ? {
              failureClass: "cancelled",
              code: "cancelled",
              message: "Workflow cancelled",
              retryable: true,
            }
          : interruptedError(),
    },
  );
}

async function resultFromCompletedRun(
  deps: AgentStepDeps,
  run: AgentRunRow,
): Promise<AgentStepResult> {
  const refs = await listDocumentsForRuns(deps.db, [run.id]);
  const docs = await getDocumentsByIds(
    deps.db,
    refs.map((r) => r.id),
  );
  const byType = (type: string) => docs.find((d) => d.type === type)?.id;

  if (run.outcome === "clarification_needed") {
    const requestDocumentId = byType("clarification_request");
    if (requestDocumentId)
      return { kind: "clarification_needed", agentRunId: run.id, requestDocumentId };
  } else if (run.outcome === "plan") {
    const requirementsDocumentId = byType("requirements");
    const planDocumentId = byType("project_plan");
    if (requirementsDocumentId && planDocumentId) {
      return { kind: "plan", agentRunId: run.id, requirementsDocumentId, planDocumentId };
    }
  }
  throw new Error(`completed run ${run.id} is missing its output documents`);
}

async function loadPromptInput(
  deps: AgentStepDeps,
  step: AgentStepInput,
): Promise<ProjectManagerPromptInput> {
  const { documents, db } = deps;
  const { input } = step;
  const { brief } = await documents.readById(db, input.briefDocumentId, briefContentSchema);
  const templates = offeredTemplates(deps.templates);

  const clarificationRounds: ClarificationRound[] = [];
  for (const round of input.clarificationRounds) {
    const request = await documents.readById(
      db,
      round.requestDocumentId,
      clarificationRequestContentSchema,
    );
    const response = await documents.readById(
      db,
      round.responseDocumentId,
      clarificationResponseContentSchema,
    );
    clarificationRounds.push({
      questions: request.clarification.questions,
      answers: response.answers,
    });
  }

  if (!input.revision) return { brief, clarificationRounds, ...(templates ? { templates } : {}) };
  if (!step.revisionFeedback) throw new Error("revision requested without feedback");
  const requirements = await documents.readById(
    db,
    input.revision.requirementsDocumentId,
    requirementsContentSchema,
  );
  const plan = await documents.readById(
    db,
    input.revision.planDocumentId,
    projectPlanContentSchema,
  );
  return {
    brief,
    clarificationRounds,
    ...(templates ? { templates } : {}),
    revision: {
      feedback: step.revisionFeedback,
      previousRequirements: requirements.requirements,
      previousPlan: plan.plan,
    },
  };
}

async function completeRun(
  deps: AgentStepDeps,
  run: AgentRunRow,
  output: ValidatedProjectManagerOutput,
): Promise<AgentStepResult> {
  let docs: PendingDocument[];
  let result: AgentStepResult;
  if (output.kind === "clarification_needed") {
    const request = pendingDocument("clarification_request", "Clarification questions", {
      summary: output.summary,
      clarification: output.clarification,
    });
    docs = [request];
    result = { kind: "clarification_needed", agentRunId: run.id, requestDocumentId: request.id };
  } else {
    const requirements = pendingDocument("requirements", "Requirements", {
      summary: output.summary,
      requirements: output.requirements,
    });
    const template = output.template
      ? {
          templateId: output.template.templateId,
          templateVersion:
            deps.templates?.catalog.get(output.template.templateId)?.manifest.version ?? "unknown",
          rationale: output.template.rationale,
        }
      : null;
    const plan = pendingDocument("project_plan", "Project plan", {
      summary: output.summary,
      requirementsDocumentId: requirements.id,
      plan: output.plan,
      template,
    });
    docs = [requirements, plan];
    result = {
      kind: "plan",
      agentRunId: run.id,
      requirementsDocumentId: requirements.id,
      planDocumentId: plan.id,
    };
  }

  const stored = await deps.documents.store(run.projectId, docs);
  try {
    await deps.db.transaction(async (tx) => {
      if (!(await lockProject(tx, run.projectId))) throw new Error("project disappeared");
      await deps.documents.insert(tx, run.projectId, stored, run.id, AGENT_ACTOR);
      const completed = await transitionAgentRun(tx, run.id, ["working"], "completed", {
        outcome: output.kind,
        endedAt: new Date(),
      });
      if (!completed) throw new Error("run left the working state before completion");
    });
  } catch (error) {
    await deps.documents.discard(stored);
    throw error;
  }
  return result;
}

async function recordUsage(
  deps: AgentStepDeps,
  run: AgentRunRow,
  calls: ModelCallRecord[],
): Promise<void> {
  await recordModelUsage(
    deps.db,
    calls.map((call) => {
      const usage = call.result?.usage ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      const servedModel = call.result?.servedModel ?? deps.config.model;
      return {
        agentRunId: run.id,
        projectId: run.projectId,
        provider: deps.provider.name,
        model: servedModel,
        requestedModel: deps.config.model,
        purpose: call.purpose,
        succeeded: call.error === null,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        estimatedCostUsd: estimateCostUsd(servedModel, usage),
        pricingVersion: PRICING_VERSION,
        providerRequestId:
          call.result?.providerRequestId ?? call.error?.details.providerRequestId ?? null,
        durationMs: call.result?.durationMs ?? null,
      };
    }),
  );
}
