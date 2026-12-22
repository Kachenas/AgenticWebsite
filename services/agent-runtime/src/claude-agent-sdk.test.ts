import type { Options, SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ClaudeAgentSdkRuntime,
  buildSubprocessEnv,
  qualifiedToolName,
  type ClaudeAgentSdkModule,
} from "./claude-agent-sdk.js";
import type { CodingRunRequest, CodingTool } from "./coding.js";
import { ProviderError } from "./provider.js";

interface FakeTool {
  name: string;
  handler: (args: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;
}

function result(overrides: Partial<Record<string, unknown>> = {}): SDKResultMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 10,
    duration_api_ms: 5,
    num_turns: 3,
    result: "",
    stop_reason: "end_turn",
    total_cost_usd: 0.42,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 5,
    },
    modelUsage: { "claude-opus-5-5": {} },
    permission_denials: [],
    structured_output: { summary: "done" },
    uuid: "00000000-0000-0000-0000-000000000000",
    session_id: "s",
    ...overrides,
  } as unknown as SDKResultMessage;
}

/** A stand-in SDK that records the options and lets the test drive tool calls. */
function fakeSdk(drive: (tools: FakeTool[], options: Options) => Promise<SDKMessage[]>) {
  const captured: { options?: Options; tools: FakeTool[] } = { tools: [] };
  const sdk = {
    tool: (name: string, _d: string, _s: unknown, handler: FakeTool["handler"]) => ({
      name,
      handler,
    }),
    createSdkMcpServer: (config: { tools: FakeTool[] }) => {
      captured.tools = config.tools;
      return { type: "sdk", name: "atlas", instance: {} };
    },
    query: ({ options }: { options?: Options }) => {
      captured.options = options;
      return (async function* () {
        for (const message of await drive(captured.tools, options ?? {})) yield message;
      })();
    },
  } as unknown as ClaudeAgentSdkModule;
  return { sdk, captured };
}

const readTool: CodingTool = {
  name: "workspace.read_file",
  description: "read",
  input: z.strictObject({ path: z.string() }),
  invoke: (input) => Promise.resolve({ isError: false, text: JSON.stringify({ echoed: input }) }),
};

function request(overrides: Partial<CodingRunRequest> = {}): CodingRunRequest {
  return {
    model: "claude-opus-5-5",
    effort: "high",
    system: "You are a developer.",
    prompt: "Do the task.",
    tools: [readTool],
    outputSchema: z.strictObject({ summary: z.string() }),
    maxTurns: 10,
    maxBudgetUsd: 2,
    timeoutMs: 5_000,
    ...overrides,
  };
}

describe("ClaudeAgentSdkRuntime", () => {
  it("disables built-in tools and isolates settings, MCP config, and permissions", async () => {
    const { sdk, captured } = fakeSdk(() => Promise.resolve([result()]));
    await new ClaudeAgentSdkRuntime({ sdk, env: {} }).run(request());
    const options = captured.options!;
    expect(options.tools).toEqual([]);
    expect(options.settingSources).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.permissionMode).toBe("dontAsk");
    expect(options.persistSession).toBe(false);
    expect(options.allowedTools).toEqual(["mcp__atlas__workspace_read_file"]);
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["atlas"]);
    expect(options.maxTurns).toBe(10);
    expect(options.maxBudgetUsd).toBe(2);
    expect(options.outputFormat).toMatchObject({ type: "json_schema" });
    expect(options.cwd).toMatch(/atlas-coding-/);

    const canUse = options.canUseTool!;
    const signal = new AbortController().signal;
    expect(
      await canUse(qualifiedToolName("workspace.read_file"), {}, {
        signal,
        toolUseID: "1",
      } as never),
    ).toMatchObject({ behavior: "allow" });
    expect(await canUse("Bash", {}, { signal, toolUseID: "2" } as never)).toMatchObject({
      behavior: "deny",
    });
  });

  it("passes only credential and proxy variables to the subprocess", () => {
    const env = buildSubprocessEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      ANTHROPIC_API_KEY: "sk-ant-test",
      DATABASE_URL: "postgresql://atlas:pw@localhost/atlas",
      REDIS_URL: "redis://localhost",
      GITHUB_TOKEN: "ghp_x",
      AWS_SECRET_ACCESS_KEY: "x",
    });
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/u",
      ANTHROPIC_API_KEY: "sk-ant-test",
    });
    expect(Object.keys(env)).not.toEqual(expect.arrayContaining(["DATABASE_URL"]));
    for (const key of ["DATABASE_URL", "REDIS_URL", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY"]) {
      expect(env).not.toHaveProperty(key);
    }
  });

  it("routes tool calls through the Atlas tool and maps the final result", async () => {
    const { sdk } = fakeSdk(async (tools) => {
      const response = await tools[0]!.handler({ path: "src/a.ts" });
      expect(response.content[0]!.text).toBe(JSON.stringify({ echoed: { path: "src/a.ts" } }));
      expect(response.isError).toBe(false);
      return [result()];
    });
    const run = await new ClaudeAgentSdkRuntime({ sdk, env: {} }).run(request());
    expect(run).toMatchObject({
      output: { summary: "done" },
      stopReason: "completed",
      turns: 3,
      reportedCostUsd: 0.42,
      servedModel: "claude-opus-5-5",
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5 },
    });
  });

  it("maps limit stops and API errors", async () => {
    const limited = fakeSdk(() =>
      Promise.resolve([
        result({ subtype: "error_max_turns", errors: ["max turns"], structured_output: undefined }),
      ]),
    );
    expect(
      await new ClaudeAgentSdkRuntime({ sdk: limited.sdk, env: {} }).run(request()),
    ).toMatchObject({
      stopReason: "max_turns",
      output: null,
      errors: ["max turns"],
    });

    const unauthorized = fakeSdk(() =>
      Promise.resolve([result({ is_error: true, api_error_status: 401 })]),
    );
    await expect(
      new ClaudeAgentSdkRuntime({ sdk: unauthorized.sdk, env: {} }).run(request()),
    ).rejects.toMatchObject({
      code: "authentication",
      retryable: false,
    });
  });

  it("reports cancellation and timeouts as provider errors", async () => {
    const hang = () =>
      fakeSdk(
        (_tools, options) =>
          new Promise((_resolve, reject) => {
            options.abortController?.signal.addEventListener("abort", () => {
              reject(new Error("aborted"));
            });
          }),
      ).sdk;
    const controller = new AbortController();
    const pending = new ClaudeAgentSdkRuntime({ sdk: hang(), env: {} }).run(
      request({ signal: controller.signal }),
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });

    const timeout = new ClaudeAgentSdkRuntime({ sdk: hang(), env: {} }).run(
      request({ timeoutMs: 20 }),
    );
    await expect(timeout).rejects.toBeInstanceOf(ProviderError);
    await expect(timeout).rejects.toMatchObject({ code: "timeout" });
  });
});
