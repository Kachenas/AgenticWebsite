import type { FailureClass } from "@atlas/contracts";
import type { z } from "zod";

/**
 * Provider-neutral model interface (ARCHITECTURE.md §4.5, PROJECT.md §2.1).
 * Provider-specific behaviour stays inside adapters; callers depend only on this module.
 */

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** A provider-native assistant turn, replayed unchanged on follow-up requests. */
export interface OpaqueAssistantTurn {
  readonly provider: string;
  readonly content: unknown;
}

export type ConversationTurn =
  { role: "user"; text: string } | { role: "assistant"; turn: OpaqueAssistantTurn };

export interface StructuredGenerationRequest {
  model: string;
  effort: Effort;
  system: string;
  messages: ConversationTurn[];
  /** Wire schema the response must follow; the caller still validates the parsed result. */
  outputSchema: z.ZodType;
  maxOutputTokens: number;
  /** Aborts the request (cancellation or run timeout). */
  signal?: AbortSignal;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
}

export type GenerationStopReason = "completed" | "max_tokens" | "refusal" | "other";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface StructuredGenerationResult {
  /** Raw text of the structured response (JSON), not yet parsed. */
  text: string;
  stopReason: GenerationStopReason;
  refusal: { category: string | null; explanation: string | null } | null;
  usage: TokenUsage;
  /** Model that actually served the response (may differ when a fallback ran). */
  servedModel: string;
  /** True when a server-side fallback model produced the response. */
  fallbackUsed: boolean;
  providerRequestId: string | null;
  assistantTurn: OpaqueAssistantTurn;
  durationMs: number;
}

export interface ProviderCapabilities {
  structuredOutput: boolean;
  streaming: boolean;
  cancellation: boolean;
  usageReporting: boolean;
}

export interface ModelProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  generateStructured(request: StructuredGenerationRequest): Promise<StructuredGenerationResult>;
}

export type ProviderErrorCode =
  | "authentication"
  | "permission_denied"
  | "rate_limited"
  | "overloaded"
  | "server_error"
  | "bad_request"
  | "request_too_large"
  | "connection"
  | "timeout"
  | "cancelled"
  | "insufficient_credits"
  | "unknown";

/** Normalised provider failure. `message` is safe to persist and show; never contains secrets. */
export class ProviderError extends Error {
  override readonly name = "ProviderError";

  constructor(
    readonly code: ProviderErrorCode,
    readonly failureClass: FailureClass,
    readonly retryable: boolean,
    message: string,
    readonly details: { status: number | null; providerRequestId: string | null } = {
      status: null,
      providerRequestId: null,
    },
  ) {
    super(message);
  }
}
