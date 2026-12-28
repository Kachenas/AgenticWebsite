import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const id = (n: number) => `00000000-0000-4000-8000-0000000007${String(n).padStart(2, "0")}`;

const approval = (n: number, status: string, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  projectId: PROJECT,
  workflowRunId: null,
  actionType: "plan_approval",
  targetRef: "plan",
  context: {},
  status,
  requestedBy: { type: "agent", id: "project-manager" },
  reviewedBy: status === "pending" ? null : { type: "user", id: "owner" },
  decisionNote: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  reviewedAt: status === "pending" ? null : "2026-12-22T11:00:00.000Z",
  ...extra,
});

const approvals = vi.fn<(status?: string) => Promise<unknown[]>>();
vi.mock("../api/endpoints.js", () => ({
  api: {
    approvals: (status?: string) => approvals(status),
    projects: () => Promise.resolve([{ id: PROJECT, name: "Boutique hotel" }]),
    decide: vi.fn(),
  },
}));

const { default: ApprovalsView } = await import("./ApprovalsView.vue");

const mountView = async () => {
  const wrapper = mount(ApprovalsView, {
    global: { stubs: { RouterLink: { template: "<a><slot /></a>" } } },
  });
  await flushPromises();
  return wrapper;
};

describe("ApprovalsView history", () => {
  beforeEach(() => {
    const all = [
      approval(1, "pending"),
      approval(2, "approved"),
      approval(3, "revision_requested", { decisionNote: "Add a Spanish version of every page." }),
      approval(4, "rejected", { decisionNote: "Out of budget." }),
      approval(5, "cancelled", { reviewedBy: null }),
    ];
    approvals.mockImplementation((status) =>
      Promise.resolve(status ? all.filter((a) => a.status === status) : all),
    );
  });

  it("keeps pending items in the inbox and decided ones in history, with notes", async () => {
    const wrapper = await mountView();
    expect(wrapper.findAll('[data-testid="approval"]')).toHaveLength(1);
    const history = wrapper.find('[data-testid="approval-history"]');
    expect(history.findAll('[data-testid^="history-0"]')).toHaveLength(4);
    expect(history.find(`[data-testid="history-${id(1)}"]`).exists()).toBe(false);
    expect(history.find(`[data-testid="history-${id(3)}"]`).text()).toContain(
      "Add a Spanish version of every page.",
    );
    expect(history.find(`[data-testid="history-${id(2)}"]`).text()).toContain("Boutique hotel");
    expect(history.find(`[data-testid="history-${id(2)}"]`).text()).toContain("by owner");
  });

  it("filters history by decision", async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-testid="history-filter"]').setValue("rejected");
    const items = wrapper.findAll('[data-testid^="history-0"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.text()).toContain("Out of budget.");
  });

  it("says when nothing has been decided", async () => {
    approvals.mockResolvedValue([]);
    const wrapper = await mountView();
    expect(wrapper.find('[data-testid="approval-history"]').text()).toContain(
      "No decided approvals",
    );
  });
});
