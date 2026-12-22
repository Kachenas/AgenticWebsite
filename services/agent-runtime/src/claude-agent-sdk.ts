import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  CanUseTool,
  Options,
  Query,
  SDKMessage,
  SDKResultMessage,
  createSdkMcpServer,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import {
  type CodingRunRequest,
  type CodingRunResult,
  type CodingRuntime,
  type CodingStopReason,
} from "./coding.js";
import { ProviderError } from "./provider.js";

export const CLAUDE_AGENT_SDK_RUNTIME = "claude-agent-sdk";
const MCP_SERVER = "atlas";

/** The SDK functions this adapter uses; injectable so tests never load or spawn the SDK. */
export interface ClaudeAgentSdkModule {
  query: (params: { prompt: string; options?: Options }) => Query | AsyncIterable<SDKMessage>;
  tool: typeof tool;
  createSdkMcpServer: typeof createSdkMcpServer;
}

/**
 * Environment for the Claude Code subprocess: only what it needs to find credentials and reach
 * the API. Atlas database/Redis URLs and other host secrets are not passed through. The
 * subprocess runs on the host but has every built-in tool disabled, so it cannot execute
 * commands or read files; workspace access is only through Atlas tools.
 */
const PASS_THROUGH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
] as const;

export function buildSubprocessEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {
    CLAUDE_AGENT_SDK_CLIENT_APP: "project-atlas/0.0.0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  for (const key of PASS_THROUGH_ENV) {
    const value = source[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  return env;
}

/** MCP tool names cannot contain dots: `workspace.read_file` → `workspace_read_file`. */
export function toMcpToolName(atlasName: string): string {
  return atlasName.replaceAll(".", "_");
}

export function qualifiedToolName(atlasName: string): string {
  return `mcp__${MCP_SERVER}__${toMcpToolName(atlasName)}`;
}

/**
 * Options for one run. Pure (given the module and scratch dir) so the isolation settings can be
 * asserted in unit tests.
 */
export function buildQueryOptions(
  sdk: ClaudeAgentSdkModule,
  request: CodingRunRequest,
  context: { cwd: string; abortController: AbortController; env: Record<string, string> },
): Options {
  const server = sdk.createSdkMcpServer({
    name: MCP_SERVER,
    version: "1.0.0",
    tools: request.tools.map((t) =>
      sdk.tool(toMcpToolName(t.name), t.description, t.input.shape, async (args: unknown) => {
        const result = await t.invoke(args);
        return { content: [{ type: "text" as const, text: result.text }], isError: result.isError };
      }),
    ),
  });
  const allowedTools = request.tools.map((t) => qualifiedToolName(t.name));
  const allowed = new Set(allowedTools);
  // Defence in depth: anything that is not an offered Atlas tool is refused.
  const canUseTool: CanUseTool = (name) =>
    Promise.resolve(
      allowed.has(name)
        ? { behavior: "allow" as const }
        : { behavior: "deny" as const, message: "Only Atlas workspace tools are available" },
    );

  return {
    model: request.model,
    effort: request.effort,
    systemPrompt: request.system,
    // No built-in tools at all: no Bash, file, web, or agent tools on the host.
    tools: [],
    mcpServers: { [MCP_SERVER]: server },
    strictMcpConfig: true,
    allowedTools,
    canUseTool,
    // Anything not pre-approved is denied instead of prompting.
    permissionMode: "dontAsk",
    // Ignore user/project/local settings, hooks, CLAUDE.md, and plugins on this machine.
    settingSources: [],
    persistSession: false,
    maxTurns: request.maxTurns,
    ...(request.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: request.maxBudgetUsd }),
    abortController: context.abortController,
    cwd: context.cwd,
    env: context.env,
    outputFormat: {
      type: "json_schema",
      schema: z.toJSONSchema(request.outputSchema),
    },
  };
}

function apiError(status: number | null | undefined, message: string): ProviderError {
  const details = { status: status ?? null, providerRequestId: null };
  if (status === 401)
    return new ProviderError("authentication", "provider_error", false, message, details);
  if (status === 403)
    return new ProviderError("permission_denied", "permission_denied", false, message, details);
  if (status === 429)
    return new ProviderError("rate_limited", "provider_error", true, message, details);
  if (status === 529)
    return new ProviderError("overloaded", "provider_error", true, message, details);
  if (status !== null && status !== undefined && status >= 500) {
    return new ProviderError("server_error", "provider_error", true, message, details);
  }
  return new ProviderError("unknown", "provider_error", false, message, details);
}

const STOP_REASONS: Record<string, CodingStopReason> = {
  success: "completed",
  error_max_turns: "max_turns",
  error_max_budget_usd: "budget_exceeded",
  error_max_structured_output_retries: "structured_output_failed",
  error_during_execution: "error",
};

/** Map the SDK's final result message to an Atlas coding result. */
export function mapResult(
  result: SDKResultMessage,
  requestedModel: string,
  durationMs: number,
): CodingRunResult {
  const usage = {
    inputTokens: result.usage.input_tokens,
    outputTokens: result.usage.output_tokens,
    cacheReadTokens: result.usage.cache_read_input_tokens,
    cacheWriteTokens: result.usage.cache_creation_input_tokens,
  };
  const servedModel = Object.keys(result.modelUsage)[0] ?? requestedModel;
  let output: unknown = null;
  let errors: string[] = [];
  if (result.subtype === "success") {
    if (result.is_error) {
      throw apiError(result.api_error_status, "The model API returned an error");
    }
    output = result.structured_output ?? null;
    if (output === null) {
      try {
        output = JSON.parse(result.result) as unknown;
      } catch {
        output = null;
      }
    }
  } else {
    errors = result.errors.slice(0, 5).map((e) => e.slice(0, 500));
  }
  return {
    output,
    stopReason: STOP_REASONS[result.subtype] ?? "error",
    turns: result.num_turns,
    usage,
    reportedCostUsd: result.total_cost_usd,
    servedModel,
    durationMs,
    errors,
  };
}

/**
 * Coding runtime backed by the Claude Agent SDK (the first intended integration, PROJECT.md §2).
 * Provider credentials stay in this host process; the workspace container never receives them.
 */
export class ClaudeAgentSdkRuntime implements CodingRuntime {
  readonly name = CLAUDE_AGENT_SDK_RUNTIME;
  readonly capabilities = {
    cancellation: true,
    usageReporting: true,
    budgetLimit: true,
    structuredOutput: true,
  };

  constructor(
    private readonly options: {
      /** Injected in tests; loaded lazily otherwise so the SDK is only imported when used. */
      sdk?: ClaudeAgentSdkModule;
      env?: NodeJS.ProcessEnv;
    } = {},
  ) {}

  async run(request: CodingRunRequest): Promise<CodingRunResult> {
    const sdk: ClaudeAgentSdkModule =
      this.options.sdk ?? (await import("@anthropic-ai/claude-agent-sdk"));
    const cwd = await mkdtemp(path.join(tmpdir(), "atlas-coding-"));
    const abortController = new AbortController();
    // An object, not a `let`: it is set inside the timer callback.
    const state = { timedOut: false };
    const timer = setTimeout(() => {
      state.timedOut = true;
      abortController.abort();
    }, request.timeoutMs);
    const onAbort = () => {
      abortController.abort();
    };
    if (request.signal?.aborted) onAbort();
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const started = performance.now();

    try {
      const options = buildQueryOptions(sdk, request, {
        cwd,
        abortController,
        env: buildSubprocessEnv(this.options.env ?? process.env),
      });
      // Cancelled (or timed out) before the query started: do not spawn the subprocess.
      if (abortController.signal.aborted) throw new Error("aborted");
      // A function so the check after the loop is not narrowed away by the one above.
      const aborted = () => abortController.signal.aborted;
      let final: SDKResultMessage | null = null;
      for await (const message of sdk.query({ prompt: request.prompt, options })) {
        if (message.type === "result") final = message;
      }
      if (aborted()) throw new Error("aborted");
      if (!final) {
        throw new ProviderError(
          "unknown",
          "provider_error",
          true,
          "The coding run ended without a result",
        );
      }
      return mapResult(final, request.model, Math.round(performance.now() - started));
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (request.signal?.aborted) {
        throw new ProviderError("cancelled", "cancelled", false, "The coding run was cancelled");
      }
      if (state.timedOut) {
        throw new ProviderError("timeout", "timeout", true, "The coding run timed out");
      }
      throw new ProviderError("unknown", "provider_error", true, "The Claude Agent SDK run failed");
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
