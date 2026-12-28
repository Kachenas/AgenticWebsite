import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const TASK = "00000000-0000-4000-8000-000000000001";
const OTHER_TASK = "00000000-0000-4000-8000-000000000002";
const runId = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`;

const task = {
  id: TASK,
  projectId: PROJECT,
  kind: "work",
  parentTaskId: null,
  workflowRunId: null,
  sourceDocumentId: null,
  planKey: "T1",
  milestoneKey: "M1",
  title: "Build the home page",
  description: "",
  status: "in_progress",
  priority: 0,
  acceptanceCriteria: ["works"],
  owner: { agentId: PROJECT, agentKey: "full-stack-developer" },
  dependsOn: [],
  dependents: [],
  completionEvidence: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  updatedAt: "2026-12-22T10:00:00.000Z",
  startedAt: null,
  completedAt: null,
};

const run = (n: number, agentKey: string, status: string, taskId: string | null = TASK) => ({
  id: runId(n),
  projectId: PROJECT,
  agentKey,
  taskId,
  status,
  outcome: null,
  error: null,
  createdAt: "2026-12-22T10:00:00.000Z",
});

const LOOP = "00000000-0000-4000-8000-000000000201";
const loop = (status: string) => ({
  id: LOOP,
  projectId: PROJECT,
  taskId: TASK,
  status,
  qaRuns: 1,
  maxQaRuns: 3,
  maxFixAttempts: 2,
  escalationReason: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  updatedAt: "2026-12-22T10:00:00.000Z",
  endedAt: null,
});

const qaLoops = vi.fn<() => Promise<unknown[]>>(() => Promise.resolve([]));
const cancelQaLoop = vi.fn<(id: string) => Promise<{ status: string }>>();
const projectRuns = vi.fn<() => Promise<unknown[]>>();
const cancelRun = vi.fn<(id: string) => Promise<{ agentRunId: string; status: string }>>();
vi.mock("../api/endpoints.js", () => ({
  api: {
    task: () => Promise.resolve(task),
    taskEvents: () => Promise.resolve([]),
    defects: () => Promise.resolve([]),
    qaLoops: () => qaLoops(),
    cancelQaLoop: (id: string) => cancelQaLoop(id),
    projectRuns: () => projectRuns(),
    cancelRun: (id: string) => cancelRun(id),
    createDelivery: vi.fn(),
    artifactUrl: (id: string) => `/api/artifacts/${id}/content`,
  },
}));

const { default: TaskDetail } = await import("./TaskDetail.vue");

const mountDetail = async () => {
  const wrapper = mount(TaskDetail, {
    props: { taskId: TASK, projectId: PROJECT },
    global: { stubs: { RouterLink: { template: "<a><slot /></a>" } } },
  });
  await flushPromises();
  return wrapper;
};

describe("TaskDetail run cancellation", () => {
  beforeEach(() => {
    projectRuns.mockReset();
    cancelRun.mockReset();
  });

  it("offers cancel only on active developer and QA runs of this task", async () => {
    projectRuns.mockResolvedValue([
      run(1, "full-stack-developer", "working"),
      run(2, "qa-engineer", "testing"),
      run(3, "full-stack-developer", "completed"),
      run(4, "full-stack-developer", "failed"),
      run(5, "project-manager", "thinking"),
      run(6, "full-stack-developer", "working", OTHER_TASK),
    ]);
    const wrapper = await mountDetail();
    const offered = [1, 2, 3, 4, 5, 6].filter((n) =>
      wrapper.find(`[data-testid="cancel-run-${runId(n)}"]`).exists(),
    );
    expect(offered).toEqual([1, 2]);
  });

  it("asks for confirmation, cancels, and reports the result", async () => {
    projectRuns.mockResolvedValue([run(1, "full-stack-developer", "working")]);
    cancelRun.mockResolvedValue({ agentRunId: runId(1), status: "cancelled" });
    const wrapper = await mountDetail();

    await wrapper.find(`[data-testid="cancel-run-${runId(1)}"]`).trigger("click");
    expect(cancelRun).not.toHaveBeenCalled();

    projectRuns.mockResolvedValue([run(1, "full-stack-developer", "cancelled")]);
    await wrapper.find(`[data-testid="confirm-cancel-${runId(1)}"]`).trigger("click");
    await flushPromises();

    expect(cancelRun).toHaveBeenCalledWith(runId(1));
    expect(wrapper.text()).toContain("Run cancelled.");
    expect(wrapper.find(`[data-testid="cancel-run-${runId(1)}"]`).exists()).toBe(false);
  });

  it("keeps the run when the user backs out", async () => {
    projectRuns.mockResolvedValue([run(1, "qa-engineer", "testing")]);
    const wrapper = await mountDetail();
    await wrapper.find(`[data-testid="cancel-run-${runId(1)}"]`).trigger("click");
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Keep running")!
      .trigger("click");
    expect(cancelRun).not.toHaveBeenCalled();
    expect(wrapper.find(`[data-testid="cancel-run-${runId(1)}"]`).exists()).toBe(true);
  });

  it("says when cancellation was only requested from a remote worker", async () => {
    projectRuns.mockResolvedValue([run(1, "full-stack-developer", "working")]);
    cancelRun.mockResolvedValue({ agentRunId: runId(1), status: "working" });
    const wrapper = await mountDetail();
    await wrapper.find(`[data-testid="cancel-run-${runId(1)}"]`).trigger("click");
    await wrapper.find(`[data-testid="confirm-cancel-${runId(1)}"]`).trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Cancellation requested");
  });

  it("shows the API error and leaves the run cancellable", async () => {
    projectRuns.mockResolvedValue([run(1, "full-stack-developer", "working")]);
    cancelRun.mockRejectedValue(new Error("Only the owner can cancel runs"));
    const wrapper = await mountDetail();
    await wrapper.find(`[data-testid="cancel-run-${runId(1)}"]`).trigger("click");
    await wrapper.find(`[data-testid="confirm-cancel-${runId(1)}"]`).trigger("click");
    await flushPromises();
    expect(wrapper.find(".error").text()).toContain("Only the owner can cancel runs");
    expect(wrapper.find(`[data-testid="cancel-run-${runId(1)}"]`).exists()).toBe(true);
  });
});

describe("TaskDetail QA loop cancellation", () => {
  beforeEach(() => {
    projectRuns.mockResolvedValue([]);
    cancelQaLoop.mockReset();
  });

  it("offers to stop only an active loop", async () => {
    for (const [status, offered] of [
      ["active", true],
      ["passed", false],
      ["escalated", false],
      ["cancelled", false],
    ] as const) {
      qaLoops.mockResolvedValue([loop(status)]);
      const wrapper = await mountDetail();
      expect(wrapper.find('[data-testid="cancel-loop"]').exists(), status).toBe(offered);
      wrapper.unmount();
    }
  });

  it("confirms, cancels the loop, and shows it ended", async () => {
    qaLoops.mockResolvedValue([loop("active")]);
    cancelQaLoop.mockResolvedValue(loop("cancelled"));
    const wrapper = await mountDetail();

    await wrapper.find('[data-testid="cancel-loop"]').trigger("click");
    expect(cancelQaLoop).not.toHaveBeenCalled();
    qaLoops.mockResolvedValue([loop("cancelled")]);
    await wrapper.find('[data-testid="confirm-cancel-loop"]').trigger("click");
    await flushPromises();

    expect(cancelQaLoop).toHaveBeenCalledWith(LOOP);
    expect(wrapper.text()).toContain("QA loop cancelled");
    expect(wrapper.find('[data-testid="cancel-loop"]').exists()).toBe(false);
  });

  it("reports a loop that ended before the cancel arrived", async () => {
    qaLoops.mockResolvedValue([loop("active")]);
    cancelQaLoop.mockResolvedValue(loop("passed"));
    const wrapper = await mountDetail();
    await wrapper.find('[data-testid="cancel-loop"]').trigger("click");
    await wrapper.find('[data-testid="confirm-cancel-loop"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("already ended (passed)");
  });
});
