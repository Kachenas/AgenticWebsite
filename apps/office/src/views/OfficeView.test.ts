import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

/**
 * Office view without WebGL (the test DOM has none): the floor plan must carry the same,
 * backend-derived information, and selecting an agent shows its run and task.
 */

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const TASK = "00000000-0000-4000-8000-000000000001";
const RUN = "00000000-0000-4000-8000-100000000001";

const agent = (key: string, displayName: string, executionEnabled = true) => ({
  id: null,
  key,
  displayName,
  role: `${displayName} role`,
  version: "1.0.0",
  promptVersion: "p1",
  provider: "fake",
  model: "claude-opus-5-5",
  inputSchemaId: "i",
  outputSchemaId: "o",
  allowedTools: [],
  permissionPolicyId: "p",
  executionEnabled,
  canModifySource: false,
  limits: { maxIterations: 1, maxToolCalls: 1, timeoutSeconds: 1 },
});
const devRun = {
  id: RUN,
  projectId: PROJECT,
  agentKey: "full-stack-developer",
  taskId: TASK,
  status: "working",
  outcome: null,
  provider: "fake",
  model: "claude-opus-5-5",
  promptVersion: "developer-implement-v2",
  correlationId: null,
  outputDocumentIds: [],
  error: null,
  usage: {
    calls: 1,
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  },
  createdAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  endedAt: null,
};

const runs: Record<string, unknown[]> = { "full-stack-developer": [devRun] };
vi.mock("../api/endpoints.js", () => ({
  api: {
    agents: () =>
      Promise.resolve([
        agent("project-manager", "Project Manager"),
        agent("full-stack-developer", "Full-stack Developer"),
        agent("ui-ux-designer", "UI/UX Designer", false),
      ]),
    approvals: () => Promise.resolve([{ id: "a1" }, { id: "a2" }]),
    agentRuns: (key: string) => Promise.resolve(runs[key] ?? []),
    task: () =>
      Promise.resolve({
        id: TASK,
        projectId: PROJECT,
        title: "Build the booking form",
        status: "in_progress",
      }),
  },
}));

const { default: OfficeView } = await import("./OfficeView.vue");

async function mountView() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: OfficeView },
      { path: "/projects/:projectId", name: "project", component: OfficeView },
      { path: "/agents", component: OfficeView },
    ],
  });
  await router.push("/");
  const wrapper = mount(OfficeView, { global: { plugins: [router] } });
  await vi.waitFor(async () => {
    await flushPromises();
    expect(wrapper.find('[data-agent="full-stack-developer"]').exists()).toBe(true);
  });
  return wrapper;
}

describe("OfficeView", () => {
  it("falls back to the floor plan when WebGL is unavailable, with agents in their rooms", async () => {
    const wrapper = await mountView();
    expect(wrapper.text()).toContain("WebGL 2 is unavailable");
    expect(wrapper.find('[data-testid="office-stage"]').exists()).toBe(false);

    const engineering = wrapper.get('[data-room="engineering"].plan-room');
    expect(engineering.text()).toContain("Full-stack Developer");
    expect(engineering.text()).toContain("Build the booking form");
    expect(engineering.text()).toContain("1 active");
    expect(wrapper.get('[data-room="executive"].plan-room').text()).toContain(
      "2 approvals waiting",
    );
    expect(wrapper.get('[data-agent="full-stack-developer"]').attributes("data-status")).toBe(
      "working",
    );
    // A role Atlas cannot run yet is shown inactive, not idle or busy.
    expect(wrapper.get('[data-agent="ui-ux-designer"]').attributes("data-status")).toBe("offline");
  });

  it("shows the selected agent's run and task from the API", async () => {
    const wrapper = await mountView();
    await wrapper.get('[data-agent="full-stack-developer"]').trigger("click");
    const profile = wrapper.get('[data-testid="agent-profile"]');
    expect(profile.text()).toContain("Full-stack Developer");
    expect(profile.get('[data-testid="profile-task"]').text()).toContain("Build the booking form");
    expect(profile.get('[data-testid="profile-run"]').attributes("data-run")).toBe(RUN);
    expect(profile.text()).toContain("developer-implement-v2");
    expect(profile.text()).toContain("1,500");

    await profile.get('button[aria-label="Close profile"]').trigger("click");
    expect(wrapper.find('[data-testid="agent-profile"]').exists()).toBe(false);
  });

  it("highlights the room chosen in room navigation", async () => {
    const wrapper = await mountView();
    await wrapper.get('nav[aria-label="Rooms"] button[data-room="qa"]').trigger("click");
    expect(wrapper.get('[data-room="qa"].plan-room').classes()).toContain("focused");
  });
});
