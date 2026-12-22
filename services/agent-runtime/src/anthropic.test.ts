import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { AnthropicProvider, SERVER_SIDE_FALLBACK_BETA } from "./anthropic.js";
import { ProviderError, type StructuredGenerationRequest } from "./provider.js";

/** Build an SSE body for a streamed Messages API response. */
function sseBody(options: {
  text: string;
  stopReason?: string;
  model?: string;
  stopDetails?: unknown;
}): string {
  const events: [string, unknown][] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: options.model ?? "claude-opus-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 1200,
            output_tokens: 1,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ],
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: options.text },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: {
          stop_reason: options.stopReason ?? "end_turn",
          stop_sequence: null,
          stop_details: options.stopDetails ?? null,
        },
        usage: { output_tokens: 640 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
}

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function providerWith(
  respond: (captured: Captured) => Response,
  options: { refusalFallbacks?: boolean } = {},
) {
  const calls: Captured[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
    const captured: Captured = {
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >,
    };
    calls.push(captured);
    return Promise.resolve(respond(captured));
  };
  const client = new Anthropic({ apiKey: "test-key-not-real", fetch: fetchImpl, maxRetries: 0 });
  return { provider: new AnthropicProvider({ client, ...options }), calls };
}

const sse = (body: string) =>
  new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "request-id": "req_abc" },
  });

const request: StructuredGenerationRequest = {
  model: "claude-opus-5-5",
  effort: "high",
  system: "SYSTEM PROMPT",
  messages: [{ role: "user", text: "brief" }],
  outputSchema: z.strictObject({ kind: z.enum(["a", "b"]), items: z.array(z.string()) }),
  maxOutputTokens: 32_000,
};

describe("AnthropicProvider.generateStructured", () => {
  it("sends a streaming structured-output request with effort and refusal fallbacks", async () => {
    const { provider, calls } = providerWith(() =>
      sse(sseBody({ text: '{"kind":"a","items":[]}' })),
    );
    await provider.generateStructured(request);

    const { body, headers } = calls[0]!;
    expect(body).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 32_000,
      stream: true,
      system: "SYSTEM PROMPT",
      messages: [{ role: "user", content: "brief" }],
      fallbacks: "default",
      output_config: { effort: "high", format: { type: "json_schema" } },
    });
    const schema = (body["output_config"] as { format: { schema: Record<string, unknown> } }).format
      .schema;
    expect(schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(headers.get("anthropic-beta")).toContain(SERVER_SIDE_FALLBACK_BETA);
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("temperature");
  });

  it("omits fallbacks when disabled", async () => {
    const { provider, calls } = providerWith(() => sse(sseBody({ text: "{}" })), {
      refusalFallbacks: false,
    });
    await provider.generateStructured(request);
    expect(calls[0]!.body).not.toHaveProperty("fallbacks");
  });

  it("returns text, usage, served model, and request id", async () => {
    const { provider } = providerWith(() => sse(sseBody({ text: '{"kind":"b","items":["x"]}' })));
    const result = await provider.generateStructured(request);
    expect(result).toMatchObject({
      text: '{"kind":"b","items":["x"]}',
      stopReason: "completed",
      refusal: null,
      servedModel: "claude-opus-5-5",
      fallbackUsed: false,
      providerRequestId: "req_abc",
      usage: { inputTokens: 1200, outputTokens: 640, cacheReadTokens: 100, cacheWriteTokens: 0 },
    });
    expect(result.assistantTurn.provider).toBe("anthropic");
  });

  it("reports refusals with their category", async () => {
    const { provider } = providerWith(() =>
      sse(
        sseBody({
          text: "",
          stopReason: "refusal",
          stopDetails: { type: "refusal", category: "cyber", explanation: "declined" },
        }),
      ),
    );
    const result = await provider.generateStructured(request);
    expect(result.stopReason).toBe("refusal");
    expect(result.refusal).toEqual({ category: "cyber", explanation: "declined" });
  });

  it("reports truncation as max_tokens", async () => {
    const { provider } = providerWith(() =>
      sse(sseBody({ text: '{"kind":"a","ite', stopReason: "max_tokens" })),
    );
    expect((await provider.generateStructured(request)).stopReason).toBe("max_tokens");
  });

  it("replays an assistant turn unchanged on a follow-up request", async () => {
    const { provider, calls } = providerWith(() => sse(sseBody({ text: "{}" })));
    const first = await provider.generateStructured(request);
    await provider.generateStructured({
      ...request,
      messages: [
        ...request.messages,
        { role: "assistant", turn: first.assistantTurn },
        { role: "user", text: "fix it" },
      ],
    });
    const messages = calls[1]!.body["messages"] as { role: string; content: unknown }[];
    expect(messages[1]).toEqual({ role: "assistant", content: first.assistantTurn.content });
  });

  it("refuses to replay a turn from another provider", async () => {
    const { provider } = providerWith(() => sse(sseBody({ text: "{}" })));
    await expect(
      provider.generateStructured({
        ...request,
        messages: [{ role: "assistant", turn: { provider: "fake", content: "x" } }],
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it.each([
    [401, "authentication", false, "authentication_error"],
    [403, "permission_denied", false, "permission_error"],
    [429, "rate_limited", true, "rate_limit_error"],
    [500, "server_error", true, "api_error"],
    [529, "overloaded", true, "overloaded_error"],
    [400, "bad_request", false, "invalid_request_error"],
  ] as const)("normalises HTTP %i to %s", async (status, code, retryable, type) => {
    const { provider } = providerWith(
      () =>
        new Response(JSON.stringify({ type: "error", error: { type, message: "nope" } }), {
          status,
          headers: { "content-type": "application/json", "request-id": "req_err" },
        }),
    );
    const error = await provider.generateStructured(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      code,
      retryable,
      failureClass: "provider_error",
      details: { status, providerRequestId: "req_err" },
    });
  });

  it("maps an insufficient-credit 400 distinctly", async () => {
    const { provider } = providerWith(
      () =>
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "Your credit balance is too low" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(provider.generateStructured(request)).rejects.toMatchObject({
      code: "insufficient_credits",
    });
  });

  it("never includes the API key in error messages", async () => {
    const { provider } = providerWith(
      () => new Response("{}", { status: 401, headers: { "content-type": "application/json" } }),
    );
    const error = (await provider.generateStructured(request).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain("test-key-not-real");
  });

  it("maps an aborted request to cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const { provider } = providerWith(() => sse(sseBody({ text: "{}" })));
    await expect(
      provider.generateStructured({ ...request, signal: controller.signal }),
    ).rejects.toMatchObject({ code: "cancelled", failureClass: "cancelled" });
  });
});
