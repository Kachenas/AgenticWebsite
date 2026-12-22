import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

import {
  ProviderError,
  type ConversationTurn,
  type GenerationStopReason,
  type ModelProvider,
  type StructuredGenerationRequest,
  type StructuredGenerationResult,
} from "./provider.js";

export const ANTHROPIC_PROVIDER = "anthropic";
/** Server-side refusal fallback (routes declined requests to a fallback model by category). */
export const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicProviderOptions {
  /** Injected for tests; defaults to a client that resolves credentials from the environment. */
  client?: Anthropic;
  /** Enable server-side refusal fallbacks (default true). */
  refusalFallbacks?: boolean;
}

function toBetaMessages(messages: ConversationTurn[]): Anthropic.Beta.BetaMessageParam[] {
  return messages.map((message): Anthropic.Beta.BetaMessageParam => {
    if (message.role === "user") return { role: "user", content: message.text };
    if (message.turn.provider !== ANTHROPIC_PROVIDER) {
      throw new ProviderError(
        "bad_request",
        "validation_error",
        false,
        "Cannot replay an assistant turn produced by a different provider",
      );
    }
    // Replayed unchanged (thinking blocks included), as the API requires.
    return {
      role: "assistant",
      content: message.turn.content as Anthropic.Beta.BetaContentBlockParam[],
    };
  });
}

function mapStopReason(reason: string | null): GenerationStopReason {
  switch (reason) {
    case "end_turn":
      return "completed";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "other";
  }
}

/**
 * Map SDK errors to normalised `ProviderError`s. Most-specific classes first. The SDK has
 * already retried transient failures (`maxRetries`, default 2) before an error reaches here.
 */
export function normalizeAnthropicError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;

  if (error instanceof Anthropic.APIUserAbortError) {
    return new ProviderError("cancelled", "cancelled", false, "Model request was cancelled");
  }
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new ProviderError("timeout", "timeout", true, "Model request timed out");
  }
  if (error instanceof Anthropic.APIError) {
    // `APIError.status` is loosely typed on the generic base class; narrow it explicitly.
    const status: unknown = error.status;
    const details = {
      status: typeof status === "number" ? status : null,
      providerRequestId: error.requestID ?? null,
    };
    const make = (
      code: ConstructorParameters<typeof ProviderError>[0],
      retryable: boolean,
      message: string,
    ) => new ProviderError(code, "provider_error", retryable, message, details);

    if (error instanceof Anthropic.AuthenticationError) {
      return make(
        "authentication",
        false,
        "Model provider rejected the credentials (run `ant auth login` or set ANTHROPIC_API_KEY)",
      );
    }
    if (error instanceof Anthropic.PermissionDeniedError) {
      return make("permission_denied", false, "Credentials lack permission for this model");
    }
    if (error instanceof Anthropic.RateLimitError) {
      return make("rate_limited", true, "Model provider rate limit reached");
    }
    if (error instanceof Anthropic.InternalServerError) {
      return error.status === 529
        ? make("overloaded", true, "Model provider is overloaded")
        : make("server_error", true, "Model provider server error");
    }
    if (error instanceof Anthropic.BadRequestError) {
      return /credit balance/i.test(error.message)
        ? make("insufficient_credits", false, "Model provider account has insufficient credits")
        : make("bad_request", false, "Model provider rejected the request as invalid");
    }
    if (details.status === 413) {
      return make("request_too_large", false, "Request is too large for the model provider");
    }
    if (error instanceof Anthropic.APIConnectionError) {
      return new ProviderError(
        "connection",
        "provider_error",
        true,
        "Could not reach the model provider",
      );
    }
    return make("unknown", false, `Model provider error (status ${String(details.status)})`);
  }
  if (error instanceof Anthropic.AnthropicError && /credential/i.test(error.message)) {
    return new ProviderError(
      "authentication",
      "provider_error",
      false,
      "No model provider credentials found (run `ant auth login` or set ANTHROPIC_API_KEY)",
    );
  }
  return new ProviderError("unknown", "provider_error", false, "Unexpected model provider failure");
}

/** Anthropic Messages API adapter: streaming structured output with adaptive thinking. */
export class AnthropicProvider implements ModelProvider {
  readonly name = ANTHROPIC_PROVIDER;
  readonly capabilities = {
    structuredOutput: true,
    streaming: true,
    cancellation: true,
    usageReporting: true,
  };

  private readonly client: Anthropic;
  private readonly refusalFallbacks: boolean;

  constructor(options: AnthropicProviderOptions = {}) {
    this.client = options.client ?? new Anthropic();
    this.refusalFallbacks = options.refusalFallbacks ?? true;
  }

  async generateStructured(
    request: StructuredGenerationRequest,
  ): Promise<StructuredGenerationResult> {
    // Use the SDK's schema transform (drops keywords structured outputs cannot enforce) but
    // not its auto-parse, which throws and would discard the response needed for a repair.
    const { type, schema } = zodOutputFormat(request.outputSchema);
    const started = performance.now();

    try {
      const stream = this.client.beta.messages.stream(
        {
          model: request.model,
          max_tokens: request.maxOutputTokens,
          system: request.system,
          messages: toBetaMessages(request.messages),
          output_config: { effort: request.effort, format: { type, schema } },
          ...(this.refusalFallbacks
            ? { betas: [SERVER_SIDE_FALLBACK_BETA], fallbacks: "default" as const }
            : {}),
        },
        {
          ...(request.signal ? { signal: request.signal } : {}),
          ...(request.timeoutMs === undefined ? {} : { timeout: request.timeoutMs }),
        },
      );
      const message = await stream.finalMessage();

      const text = message.content
        .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
        .map((block) => block.text)
        .join("");
      const stopReason = mapStopReason(message.stop_reason);
      const fallbackUsed =
        message.usage.iterations?.some((entry) => entry.type === "fallback_message") ?? false;

      return {
        text,
        stopReason,
        refusal:
          stopReason === "refusal"
            ? {
                category: message.stop_details?.category ?? null,
                explanation: message.stop_details?.explanation ?? null,
              }
            : null,
        usage: {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
          cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
        },
        servedModel: message.model,
        fallbackUsed,
        providerRequestId: stream.request_id ?? null,
        assistantTurn: { provider: ANTHROPIC_PROVIDER, content: message.content },
        durationMs: Math.round(performance.now() - started),
      };
    } catch (error) {
      throw normalizeAnthropicError(error);
    }
  }
}
