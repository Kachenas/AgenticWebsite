import {
  ProviderError,
  type ModelProvider,
  type StructuredGenerationRequest,
  type StructuredGenerationResult,
  type TokenUsage,
} from "./provider.js";

export const FAKE_PROVIDER = "fake";

/** One scripted reply: JSON-serialisable output, a raw string, a full result override, or an error. */
export type FakeReply =
  | { output: unknown }
  | { text: string }
  | { result: Partial<StructuredGenerationResult> }
  | { error: ProviderError }
  | ((request: StructuredGenerationRequest) => FakeReply | Promise<FakeReply>);

/**
 * Deterministic provider for tests and offline development (`AI_PROVIDER=fake`).
 * Never calls a network service. Replies are consumed in order; when exhausted, `fallback`
 * (if given) is used for every further request.
 */
export class FakeProvider implements ModelProvider {
  readonly name = FAKE_PROVIDER;
  readonly capabilities = {
    structuredOutput: true,
    streaming: false,
    cancellation: true,
    usageReporting: true,
  };
  readonly requests: StructuredGenerationRequest[] = [];

  constructor(
    private readonly replies: FakeReply[] = [],
    private readonly options: {
      fallback?: FakeReply;
      delayMs?: number;
      /** Usage reported per call. Tests set realistic numbers; the offline demo reports zero. */
      usage?: TokenUsage;
    } = {},
  ) {}

  async generateStructured(
    request: StructuredGenerationRequest,
  ): Promise<StructuredGenerationResult> {
    this.requests.push(request);
    await this.wait(request.signal);

    let reply = this.replies.shift() ?? this.options.fallback;
    if (!reply) throw new Error("FakeProvider has no scripted reply left");
    while (typeof reply === "function") reply = await reply(request);

    if ("error" in reply) throw reply.error;

    const text =
      "output" in reply ? JSON.stringify(reply.output) : "text" in reply ? reply.text : "";
    const base: StructuredGenerationResult = {
      text,
      stopReason: "completed",
      refusal: null,
      usage: this.options.usage ?? {
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      servedModel: request.model,
      fallbackUsed: false,
      providerRequestId: `fake_req_${String(this.requests.length)}`,
      assistantTurn: { provider: FAKE_PROVIDER, content: text },
      durationMs: 1,
    };
    return "result" in reply ? { ...base, ...reply.result } : base;
  }

  private async wait(signal: AbortSignal | undefined): Promise<void> {
    const delayMs = this.options.delayMs ?? 0;
    const cancelled = () =>
      new ProviderError("cancelled", "cancelled", false, "Model request was cancelled");
    if (signal?.aborted) throw cancelled();
    if (delayMs === 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(cancelled());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
