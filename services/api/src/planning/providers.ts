import {
  AnthropicProvider,
  ClaudeAgentSdkRuntime,
  FakeCodingRuntime,
  FakeProvider,
  type CodingRuntime,
  type FakeReply,
  type ModelProvider,
} from "@atlas/agent-runtime";
import { sampleClarificationOutput, sampleDeveloperScript, samplePlanOutput } from "@atlas/agents";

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
