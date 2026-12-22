import { projectManagerOutputSchema, type AgentRunError } from "@atlas/contracts";
import {
  ProviderError,
  type ConversationTurn,
  type Effort,
  type ModelProvider,
  type StructuredGenerationResult,
} from "@atlas/agent-runtime";

import { PROJECT_MANAGER_DEFINITION } from "./definition.js";
import {
  PROJECT_MANAGER_SYSTEM_PROMPT,
  buildProjectManagerUserMessage,
  isPlanRequired,
  type ProjectManagerPromptInput,
} from "./prompt.js";
import { validateProjectManagerOutput, type ValidatedProjectManagerOutput } from "./validate.js";

export interface ProjectManagerRunOptions {
  provider: ModelProvider;
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** Per model-call timeout. */
  requestTimeoutMs?: number;
}

/** One model call made during a run, successful or not, for usage and audit records. */
export interface ModelCallRecord {
  attempt: number;
  purpose: "generate" | "repair";
  result: StructuredGenerationResult | null;
  error: ProviderError | null;
}

export type ProjectManagerRunResult =
  | { ok: true; output: ValidatedProjectManagerOutput; calls: ModelCallRecord[] }
  | { ok: false; error: AgentRunError; calls: ModelCallRecord[] };

function repairMessage(problems: string[]): string {
  return [
    "Your previous response did not pass validation:",
    ...problems.map((p) => `- ${p}`),
    "Return a corrected, complete JSON object that fixes every problem above. Keep everything else unchanged.",
  ].join("\n");
}

/**
 * Run the Project Manager once: generate, validate, and repair at most
 * `limits.maxRepairAttempts` times (AGENTS.md §8: bounded retries; §10: validated output).
 * Never throws for provider or validation failures; returns them as a classified error.
 */
export async function runProjectManager(
  input: ProjectManagerPromptInput,
  options: ProjectManagerRunOptions,
): Promise<ProjectManagerRunResult> {
  const { limits } = PROJECT_MANAGER_DEFINITION;
  const planRequired = isPlanRequired(input);
  const messages: ConversationTurn[] = [
    { role: "user", text: buildProjectManagerUserMessage(input) },
  ];
  const calls: ModelCallRecord[] = [];
  let lastProblems: string[] = [];

  for (let attempt = 1; attempt <= 1 + limits.maxRepairAttempts; attempt++) {
    const purpose = attempt === 1 ? "generate" : "repair";
    let result: StructuredGenerationResult;
    try {
      result = await options.provider.generateStructured({
        model: options.model,
        effort: options.effort,
        system: PROJECT_MANAGER_SYSTEM_PROMPT,
        messages,
        outputSchema: projectManagerOutputSchema,
        maxOutputTokens: options.maxOutputTokens,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.requestTimeoutMs === undefined ? {} : { timeoutMs: options.requestTimeoutMs }),
      });
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError("unknown", "provider_error", false, "Unexpected provider failure");
      calls.push({ attempt, purpose, result: null, error: providerError });
      return {
        ok: false,
        calls,
        error: {
          failureClass: providerError.failureClass,
          code: providerError.code,
          message: providerError.message,
          retryable: providerError.retryable,
        },
      };
    }
    calls.push({ attempt, purpose, result, error: null });

    if (result.stopReason === "refusal") {
      const category = result.refusal?.category;
      return {
        ok: false,
        calls,
        error: {
          failureClass: "provider_error",
          code: "refusal",
          message: `The model declined this request${category ? ` (category: ${category})` : ""}`,
          retryable: false,
        },
      };
    }
    if (result.stopReason === "max_tokens") {
      return {
        ok: false,
        calls,
        error: {
          failureClass: "validation_error",
          code: "output_truncated",
          message: "The model output hit the token limit before completing",
          retryable: false,
        },
      };
    }

    const validation = validateProjectManagerOutput(result.text, {
      planRequired,
      ...(input.templates ? { templateIds: input.templates.map((t) => t.id) } : {}),
    });
    if (validation.ok) return { ok: true, output: validation.value, calls };

    lastProblems = validation.problems;
    messages.push(
      { role: "assistant", turn: result.assistantTurn },
      { role: "user", text: repairMessage(validation.problems) },
    );
  }

  return {
    ok: false,
    calls,
    error: {
      failureClass: "validation_error",
      code: "invalid_output",
      message: `Model output failed validation after ${String(limits.maxRepairAttempts)} repair attempt(s): ${lastProblems.slice(0, 5).join("; ")}`,
      retryable: true,
    },
  };
}
