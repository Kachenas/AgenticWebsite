import type { z } from "zod";

import type { Effort, TokenUsage } from "./provider.js";

/**
 * Provider-neutral coding runtime (ARCHITECTURE.md §4.5, IMPLEMENTATION_PLAN.md Phase 5,
 * ADR-009). A coding runtime runs an agentic tool-use loop; it can act on a workspace ONLY
 * through the `tools` it is given, each of which Atlas authorizes and audits. Runtimes must not
 * expose their own filesystem, shell, or network tools.
 */

export interface CodingToolResult {
  isError: boolean;
  /** JSON or text returned to the model. */
  text: string;
}

export interface CodingTool {
  /** Atlas tool name, e.g. `workspace.read_file`. */
  name: string;
  description: string;
  input: z.ZodObject;
  invoke(input: unknown): Promise<CodingToolResult>;
}

export interface CodingRunRequest {
  model: string;
  effort: Effort;
  system: string;
  prompt: string;
  tools: readonly CodingTool[];
  /** Final structured output the run must produce; the caller still validates it. */
  outputSchema: z.ZodType;
  maxTurns: number;
  /** Provider-side spend cap for this run, when the runtime supports one. */
  maxBudgetUsd?: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type CodingStopReason =
  "completed" | "max_turns" | "budget_exceeded" | "structured_output_failed" | "error";

export interface CodingRunResult {
  /** Parsed structured output (not yet validated), or null when none was produced. */
  output: unknown;
  stopReason: CodingStopReason;
  turns: number;
  usage: TokenUsage;
  /** Cost reported by the runtime itself, when it reports one. */
  reportedCostUsd: number | null;
  servedModel: string;
  durationMs: number;
  /** Safe error messages from the runtime (no credentials). */
  errors: string[];
}

export interface CodingRuntimeCapabilities {
  cancellation: boolean;
  usageReporting: boolean;
  budgetLimit: boolean;
  structuredOutput: boolean;
}

export interface CodingRuntime {
  readonly name: string;
  readonly capabilities: CodingRuntimeCapabilities;
  /** Throws `ProviderError` for cancellation, timeout, authentication, and transport failures. */
  run(request: CodingRunRequest): Promise<CodingRunResult>;
}

export const ZERO_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};
