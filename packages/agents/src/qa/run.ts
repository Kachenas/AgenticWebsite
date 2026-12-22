import { testPlanSchema, type AgentRunError, type TestPlan } from "@atlas/contracts";
import {
  ProviderError,
  type ConversationTurn,
  type Effort,
  type ModelProvider,
  type StructuredGenerationResult,
} from "@atlas/agent-runtime";

import type { ModelCallRecord } from "../project-manager/run.js";
import { buildQaPlanPrompt, type QaPlanPromptInput } from "./prompt.js";
import { validateTestPlan } from "./validate.js";

export const QA_MAX_REPAIR_ATTEMPTS = 1;

export interface QaPlannerOptions {
  provider: ModelProvider;
  model: string;
  effort: Effort;
  system: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export type QaPlannerResult =
  | { ok: true; plan: TestPlan; uncovered: string[]; calls: ModelCallRecord[] }
  | { ok: false; error: AgentRunError; calls: ModelCallRecord[] };

/** Ask the QA agent for a test plan; validate and repair at most once. Never throws. */
export async function runQaPlanner(
  input: QaPlanPromptInput,
  options: QaPlannerOptions,
): Promise<QaPlannerResult> {
  const messages: ConversationTurn[] = [{ role: "user", text: buildQaPlanPrompt(input) }];
  const calls: ModelCallRecord[] = [];
  const context = {
    acceptanceCriteria: input.acceptanceCriteria,
    requiredCaseKeys: input.openDefects.map((d) => d.testCaseKey),
  };
  let problems: string[] = [];

  for (let attempt = 1; attempt <= 1 + QA_MAX_REPAIR_ATTEMPTS; attempt++) {
    const purpose = attempt === 1 ? "generate" : "repair";
    let result: StructuredGenerationResult;
    try {
      result = await options.provider.generateStructured({
        model: options.model,
        effort: options.effort,
        system: options.system,
        messages,
        outputSchema: testPlanSchema,
        maxOutputTokens: options.maxOutputTokens,
        ...(options.signal ? { signal: options.signal } : {}),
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
    if (result.stopReason === "refusal" || result.stopReason === "max_tokens") {
      return {
        ok: false,
        calls,
        error: {
          failureClass: result.stopReason === "refusal" ? "provider_error" : "validation_error",
          code: result.stopReason === "refusal" ? "refusal" : "output_truncated",
          message:
            result.stopReason === "refusal"
              ? "The model declined to write a test plan"
              : "The test plan hit the token limit",
          retryable: false,
        },
      };
    }
    const validation = validateTestPlan(result.text, context);
    if (validation.ok)
      return { ok: true, plan: validation.value, uncovered: validation.uncovered, calls };
    problems = validation.problems;
    messages.push(
      { role: "assistant", turn: result.assistantTurn },
      {
        role: "user",
        text: [
          "Your test plan did not pass validation:",
          ...problems.map((p) => `- ${p}`),
          "Return a corrected, complete plan.",
        ].join("\n"),
      },
    );
  }
  return {
    ok: false,
    calls,
    error: {
      failureClass: "validation_error",
      code: "invalid_output",
      message: `Test plan failed validation: ${problems.slice(0, 5).join("; ")}`,
      retryable: true,
    },
  };
}
