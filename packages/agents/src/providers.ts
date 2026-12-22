import {
  AnthropicProvider,
  ClaudeAgentSdkRuntime,
  FakeCodingRuntime,
  FakeProvider,
  type CodingRuntime,
  type FakeReply,
  type ModelProvider,
} from "@atlas/agent-runtime";
import { sampleDeveloperScript } from "./developer/fixtures.js";
import { sampleClarificationOutput, samplePlanOutput } from "./project-manager/fixtures.js";
import { sampleTestPlan } from "./qa/fixtures.js";

/**
 * Offline demo reply for `AI_PROVIDER=fake`: asks clarification questions for a fresh brief and
 * returns a sample plan once answers are present. Outputs are labelled "[sample]".
 */
export const fakeDemoReply: FakeReply = (request) => {
  const first = request.messages[0];
  const hasAnswers = first?.role === "user" && first.text.includes("<answers");
  return { output: hasAnswers ? samplePlanOutput() : sampleClarificationOutput() };
};

export function createModelProvider(kind: "anthropic" | "fake"): ModelProvider {
  return kind === "fake"
    ? new FakeProvider([], {
        fallback: fakeDemoReply,
        delayMs: 1_500,
        // No model runs, so no tokens are used and nothing counts against the budget.
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      })
    : new AnthropicProvider();
}

/** Coding runtime for developer runs (ADR-009). `fake` calls no model and spends nothing. */
export function createCodingRuntime(kind: "claude-agent-sdk" | "fake"): CodingRuntime {
  return kind === "fake"
    ? new FakeCodingRuntime(sampleDeveloperScript)
    : new ClaudeAgentSdkRuntime();
}

/** Acceptance criteria from a QA plan prompt (numbered list after the criteria heading). */
export function criteriaFromQaPrompt(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith("Acceptance criteria"));
  if (start === -1) return [];
  const criteria: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\d+\. (.+)$/.exec(line);
    if (!match?.[1]) break;
    criteria.push(match[1]);
  }
  return criteria;
}

/**
 * Model provider for the QA agent's test plans. `fake` returns a labelled smoke-test plan built
 * from the task's criteria and calls no model.
 */
export function createQaModelProvider(kind: "anthropic" | "fake"): ModelProvider {
  if (kind !== "fake") return new AnthropicProvider();
  return new FakeProvider([], {
    fallback: (request) => {
      const first = request.messages[0];
      const prompt = first?.role === "user" ? first.text : "";
      return { output: sampleTestPlan(criteriaFromQaPrompt(prompt)) };
    },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
}
