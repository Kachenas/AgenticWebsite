import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const RUN = "00000000-0000-4000-8000-100000000001";
const now = new Date().toISOString();

const overview = {
  generatedAt: now,
  windowHours: 24,
  components: [
    {
      component: "api",
      instanceId: "11111111-aaaa",
      host: "mac",
      pid: 1,
      status: "ok",
      freshness: "fresh",
      beatAt: now,
      startedAt: now,
      intervalMs: 10_000,
      details: {},
    },
    {
      component: "developer-executor",
      instanceId: "22222222-bbbb",
      host: "old",
      pid: 2,
      status: "ok",
      freshness: "stale",
      beatAt: now,
      startedAt: now,
      intervalMs: 10_000,
      details: {},
    },
  ],
  queue: {
    queuedRuns: 0,
    oldestQueuedAt: null,
    activeRuns: 1,
    runningWorkflows: 0,
    waitingWorkflows: 1,
    oldestWaitingWorkflowAt: now,
  },
  runHealth: [
    {
      runId: RUN,
      agentKey: "full-stack-developer",
      projectId: PROJECT,
      taskId: null,
      status: "working",
      reason: "stalled",
      instanceId: "11111111-aaaa",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      lastActivityAt: now,
      idleMs: 900_000,
    },
  ],
  agents: [
    {
      agentKey: "project-manager",
      total: 4,
      byStatus: { completed: 3, failed: 1 },
      p50Ms: 1_200,
      p95Ms: 3_400,
    },
  ],
  tools: [{ toolName: "workspace.read_file", total: 9, failed: 0, denied: 1, p95Ms: 40 }],
  spend: {
    projects: [
      {
        projectId: PROJECT,
        projectName: "Hotel",
        limitUsd: 0.5,
        source: "project",
        spentUsd: 0.52,
        remainingUsd: 0,
        usedFraction: 1.04,
        warning: true,
        exhausted: true,
        unpricedCalls: 1,
        pricingVersions: [],
      },
    ],
    breakdown: [],
  },
  recentTraces: [
    {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      rootName: "POST /tasks/:taskId/execute",
      startedAt: now,
      durationMs: 1_500,
      spanCount: 12,
      errorCount: 0,
      projectId: PROJECT,
      taskId: null,
    },
  ],
  telemetry: { otlpExport: false, langsmith: false, spanRetentionDays: 7 },
};
const evaluation = (id: string, fingerprint: string, createdAt: string) => ({
  id,
  suite: "eval.project-manager.v1",
  datasetVersion: "2026-12-22.1",
  agentKey: "project-manager",
  agentVersion: "1.0.0",
  promptVersion: "pm-brief-analysis-v2",
  provider: "replay",
  model: "claude-opus-5-5",
  mode: "replay",
  caseCount: 7,
  passedCount: 7,
  fingerprint,
  startedAt: createdAt,
  endedAt: createdAt,
  createdAt,
});

vi.mock("../api/endpoints.js", () => ({
  api: {
    monitoring: () => Promise.resolve(overview),
    evaluations: () =>
      Promise.resolve([
        evaluation("00000000-0000-4000-8000-000000000002", "abc", now),
        evaluation("00000000-0000-4000-8000-000000000001", "abc", now),
      ]),
  },
}));

const { default: MonitoringView } = await import("./MonitoringView.vue");

describe("MonitoringView", () => {
  it("shows stale components, stuck runs, exhausted budgets, traces, and evaluations", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: MonitoringView },
        { path: "/projects/:projectId", name: "project", component: MonitoringView },
        { path: "/traces/:traceId", name: "trace", component: MonitoringView },
      ],
    });
    await router.push("/");
    const wrapper = mount(MonitoringView, { global: { plugins: [router] } });
    await vi.waitFor(async () => {
      await flushPromises();
      expect(wrapper.find('[data-testid="components"]').exists()).toBe(true);
    });

    const stale = wrapper.get('[data-component="developer-executor"]');
    expect(stale.attributes("data-freshness")).toBe("stale");
    expect(stale.text()).toContain("stale");
    expect(wrapper.get('[data-testid="stuck-runs"]').text()).toContain("stalled");
    expect(wrapper.get('[data-testid="stuck-runs"]').text()).toContain("idle 15 min");
    expect(wrapper.get('[data-testid="spend"]').text()).toContain("exhausted");
    expect(wrapper.get('[data-testid="spend"]').text()).toContain("+1 unpriced");
    expect(wrapper.get('[data-testid="agent-stats"]').text()).toContain("3.4 s");
    expect(wrapper.get('[data-testid="recent-traces"]').text()).toContain(
      "POST /tasks/:taskId/execute",
    );
    const evals = wrapper.get('[data-testid="evaluations"]').text();
    expect(evals).toContain("7/7 passed");
    expect(evals).toContain("same result as the previous run");
  });
});
