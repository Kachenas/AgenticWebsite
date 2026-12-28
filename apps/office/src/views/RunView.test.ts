import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const RUN = "00000000-0000-4000-8000-000000000501";
const TASK = "00000000-0000-4000-8000-000000000502";

const run = (extra: Record<string, unknown> = {}) => ({
  id: RUN,
  projectId: PROJECT,
  agentKey: "full-stack-developer",
  taskId: TASK,
  status: "completed",
  outcome: "implemented",
  provider: "fake",
  model: "fake-model",
  promptVersion: "developer.v1",
  correlationId: null,
  input: {},
  outputDocumentIds: [],
  error: null,
  usage: {
    calls: 3,
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedCostUsd: 0.0421,
  },
  createdAt: "2026-12-22T10:00:00.000Z",
  startedAt: "2026-12-22T10:00:00.000Z",
  endedAt: "2026-12-22T10:00:12.500Z",
  ...extra,
});

const call = (sequence: number, toolName: string, status: string, extra = {}) => ({
  id: `00000000-0000-4000-8000-0000000006${String(sequence).padStart(2, "0")}`,
  projectId: PROJECT,
  agentRunId: RUN,
  taskId: TASK,
  workspaceId: null,
  toolName,
  status,
  inputSummary: { path: "src/App.vue" },
  outputSummary: { bytes: 512 },
  error: null,
  durationMs: 40,
  sequence,
  startedAt: "2026-12-22T10:00:01.000Z",
  ...extra,
});

const getRun = vi.fn<() => Promise<unknown>>();
const toolCalls = vi.fn<() => Promise<unknown[]>>();
vi.mock("../api/endpoints.js", () => ({
  api: { run: () => getRun(), toolCalls: () => toolCalls() },
}));

const { default: RunView } = await import("./RunView.vue");

const mountView = async () => {
  const wrapper = mount(RunView, {
    props: { runId: RUN },
    global: { stubs: { RouterLink: { template: "<a><slot /></a>" } } },
  });
  await flushPromises();
  return wrapper;
};

describe("RunView", () => {
  beforeEach(() => {
    getRun.mockResolvedValue(run());
    toolCalls.mockResolvedValue([]);
  });

  it("summarizes the run: model, timing, usage", async () => {
    const wrapper = await mountView();
    const text = wrapper.find('[data-testid="run-summary"]').text();
    expect(text).toContain("fake · fake-model");
    expect(text).toContain("prompt developer.v1");
    expect(text).toContain("ran 12.5 s");
    expect(wrapper.find('[data-testid="run-usage"]').text()).toContain("$0.04");
    expect(text).toContain("task trace");
  });

  it("lists tool calls in sequence and marks denied and failed ones", async () => {
    toolCalls.mockResolvedValue([
      call(3, "workspace.execute_command", "denied", {
        inputSummary: { command: "npm install left-pad" },
        error: { code: "requires_approval", message: "Dependency installation needs approval" },
      }),
      call(1, "workspace.read_file", "succeeded"),
      call(2, "workspace.write_file", "failed", {
        error: { code: "outside_workspace", message: "Path escapes the workspace" },
      }),
    ]);
    const wrapper = await mountView();
    expect(wrapper.find('[data-testid="tool-calls"] h2').text()).toContain(
      "3 · 1 failed · 1 denied",
    );
    const rows = wrapper.findAll('[data-testid^="tool-call-"]');
    expect(rows.map((r) => r.attributes("data-testid"))).toEqual([
      "tool-call-1",
      "tool-call-2",
      "tool-call-3",
    ]);
    expect(rows[0]?.text()).toContain("path: src/App.vue");
    expect(rows[0]?.text()).toContain("bytes: 512");
    expect(rows[2]?.classes()).toContain("denied");
    expect(rows[2]?.text()).toContain("Dependency installation needs approval");
    expect(rows[1]?.classes()).toContain("failed");
  });

  it("explains an empty list for planning runs and shows a run error", async () => {
    getRun.mockResolvedValue(
      run({
        agentKey: "project-manager",
        taskId: null,
        status: "failed",
        outcome: null,
        endedAt: null,
        usage: { ...run().usage, estimatedCostUsd: null },
        error: {
          failureClass: "provider_error",
          code: "rate_limited",
          message: "Provider rate limit",
          retryable: true,
        },
      }),
    );
    const wrapper = await mountView();
    expect(wrapper.find('[data-testid="tool-calls"]').text()).toContain("made no tool calls");
    expect(wrapper.find('[data-testid="run-error"]').text()).toContain("Provider rate limit");
    expect(wrapper.find('[data-testid="run-usage"]').text()).toContain("cost unknown");
    expect(wrapper.text()).not.toContain("task trace");
  });

  it("still shows the run when its tool calls cannot be loaded", async () => {
    toolCalls.mockRejectedValue(new Error("Route not found"));
    const wrapper = await mountView();
    expect(wrapper.find('[data-testid="run-status"]').text()).toBe("completed");
    expect(wrapper.find('[data-testid="tool-calls-error"]').text()).toContain("Route not found");
    expect(wrapper.text()).not.toContain("made no tool calls");
  });

  it("shows an API error", async () => {
    getRun.mockRejectedValue(new Error("Agent run not found"));
    const wrapper = await mountView();
    expect(wrapper.find(".error").text()).toContain("Agent run not found");
  });
});
