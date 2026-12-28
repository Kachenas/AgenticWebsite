import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const WORKFLOW = "00000000-0000-4000-8000-000000000301";
const ID = "00000000-0000-4000-8000-000000000302";

const workflow = (status: string, extra: Record<string, unknown> = {}) => ({
  id: WORKFLOW,
  projectId: PROJECT,
  graphName: "project-planning",
  graphVersion: "1",
  threadId: WORKFLOW,
  status,
  currentPhase: "planning",
  outcome: null,
  pendingAction: null,
  pauseRequested: false,
  summary: {},
  error: null,
  correlationId: null,
  startedAt: "2026-12-22T10:00:00.000Z",
  endedAt: null,
  updatedAt: "2026-12-22T10:00:00.000Z",
  ...extra,
});

const workflows = vi.fn<() => Promise<unknown[]>>();
const pauseWorkflow = vi.fn<(id: string) => Promise<unknown>>(() => Promise.resolve({}));
const resumeWorkflow = vi.fn<(id: string) => Promise<unknown>>(() => Promise.resolve({}));
const cancelWorkflow = vi.fn<(id: string) => Promise<unknown>>(() => Promise.resolve({}));
vi.mock("../api/endpoints.js", () => ({
  api: {
    workflows: () => workflows(),
    pauseWorkflow: (id: string) => pauseWorkflow(id),
    resumeWorkflow: (id: string) => resumeWorkflow(id),
    cancelWorkflow: (id: string) => cancelWorkflow(id),
    // The plan documents are not needed for these controls; leave them loading.
    document: () => new Promise(() => undefined),
  },
}));

const { default: WorkflowPanel } = await import("./WorkflowPanel.vue");

const mountPanel = async () => {
  const wrapper = mount(WorkflowPanel, { props: { projectId: PROJECT } });
  await flushPromises();
  return wrapper;
};
const has = (wrapper: Awaited<ReturnType<typeof mountPanel>>, id: string) =>
  wrapper.find(`[data-testid="${id}"]`).exists();

describe("WorkflowPanel planning controls", () => {
  beforeEach(() => {
    pauseWorkflow.mockClear();
    resumeWorkflow.mockClear();
    cancelWorkflow.mockClear();
  });

  it("offers only the controls the workflow's state allows", async () => {
    const cases = [
      [workflow("running"), { pause: true, resume: false, cancel: true }],
      [workflow("running", { pauseRequested: true }), { pause: false, resume: true, cancel: true }],
      [workflow("paused"), { pause: false, resume: true, cancel: true }],
      [workflow("waiting"), { pause: false, resume: false, cancel: true }],
      [
        workflow("completed", { outcome: "approved" }),
        { pause: false, resume: false, cancel: false },
      ],
      [workflow("cancelled"), { pause: false, resume: false, cancel: false }],
      [workflow("failed"), { pause: false, resume: false, cancel: false }],
    ] as const;
    for (const [w, expected] of cases) {
      workflows.mockResolvedValue([w]);
      const wrapper = await mountPanel();
      const label = `${w.status}${w.pauseRequested ? " (pause requested)" : ""}`;
      expect(
        {
          pause: has(wrapper, "pause-workflow"),
          resume: has(wrapper, "resume-workflow"),
          cancel: has(wrapper, "cancel-workflow"),
        },
        label,
      ).toEqual(expected);
      wrapper.unmount();
    }
  });

  it("pauses a running workflow and shows the request is pending", async () => {
    workflows.mockResolvedValue([workflow("running")]);
    const wrapper = await mountPanel();
    workflows.mockResolvedValue([workflow("running", { pauseRequested: true })]);
    await wrapper.find('[data-testid="pause-workflow"]').trigger("click");
    await flushPromises();
    expect(pauseWorkflow).toHaveBeenCalledWith(WORKFLOW);
    expect(wrapper.text()).toContain("Pause requested");
    expect(wrapper.find('[data-testid="resume-workflow"]').text()).toBe("Keep going");
  });

  it("resumes a paused workflow", async () => {
    workflows.mockResolvedValue([workflow("paused")]);
    const wrapper = await mountPanel();
    expect(wrapper.text()).toContain("Planning is paused");
    await wrapper.find('[data-testid="resume-workflow"]').trigger("click");
    await flushPromises();
    expect(resumeWorkflow).toHaveBeenCalledWith(WORKFLOW);
  });

  it("asks before cancelling and warns that a pending approval goes too", async () => {
    workflows.mockResolvedValue([
      workflow("waiting", {
        currentPhase: "approval",
        pendingAction: {
          type: "approval",
          approvalId: ID,
          requirementsDocumentId: ID,
          planDocumentId: ID,
        },
      }),
    ]);
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="cancel-workflow"]').trigger("click");
    expect(cancelWorkflow).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("The pending plan approval is cancelled too.");

    workflows.mockResolvedValue([workflow("cancelled")]);
    await wrapper.find('[data-testid="confirm-cancel-workflow"]').trigger("click");
    await flushPromises();
    expect(cancelWorkflow).toHaveBeenCalledWith(WORKFLOW);
    // A cancelled workflow lets the owner submit a new brief.
    expect(wrapper.find("#brief").exists()).toBe(true);
  });

  it("keeps planning when the user backs out of cancelling", async () => {
    workflows.mockResolvedValue([workflow("running")]);
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="cancel-workflow"]').trigger("click");
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Keep planning")!
      .trigger("click");
    expect(cancelWorkflow).not.toHaveBeenCalled();
    expect(has(wrapper, "cancel-workflow")).toBe(true);
  });

  it("shows a conflict from the API", async () => {
    workflows.mockResolvedValue([workflow("running")]);
    pauseWorkflow.mockRejectedValueOnce(new Error("The workflow is already waiting for input"));
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="pause-workflow"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("already waiting for input");
  });
});
