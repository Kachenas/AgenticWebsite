import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const task = (planKey: string, status: string, extra: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-0000000000${planKey.slice(1).padStart(2, "0")}`,
  projectId: PROJECT,
  kind: "work",
  parentTaskId: null,
  workflowRunId: null,
  sourceDocumentId: null,
  planKey,
  milestoneKey: "M1",
  title: `Task ${planKey}`,
  description: "",
  status,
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
  ...extra,
});

const tasks = vi.fn<() => Promise<unknown[]>>();
const execute = vi.fn<(id: string) => Promise<unknown>>(() => Promise.resolve({}));
vi.mock("../api/endpoints.js", () => ({
  api: { tasks: () => tasks(), execute: (id: string) => execute(id), verify: vi.fn() },
}));

const { default: TaskBoard } = await import("./TaskBoard.vue");

describe("TaskBoard", () => {
  it("shows persisted statuses in columns and only offers valid actions", async () => {
    tasks.mockResolvedValue([
      task("T1", "ready"),
      task("T2", "in_review"),
      task("T3", "pending"),
      task("T4", "ready", {
        kind: "defect",
        planKey: "T2-TC1",
        owner: { agentId: PROJECT, agentKey: "full-stack-developer" },
      }),
    ]);
    const wrapper = mount(TaskBoard, { props: { projectId: PROJECT, selectedId: null } });
    await flushPromises();
    const columns = wrapper.findAll(".column");
    expect(columns.map((c) => c.find("h3").text())).toEqual([
      "Planned 3",
      "In progress 0",
      "In review 1",
      "Blocked 0",
      "Done 0",
    ]);
    expect(wrapper.find('[data-testid="task-T1"]').text()).toContain("Run developer");
    expect(wrapper.find('[data-testid="task-T3"]').text()).not.toContain("Run developer");
    expect(wrapper.find('[data-testid="task-T2"]').text()).toContain("Run QA");
    expect(wrapper.find('[data-testid="task-T2-TC1"]').text()).toContain("defect");

    await wrapper.find('[data-testid="task-T1"] button').trigger("click");
    await flushPromises();
    expect(execute).toHaveBeenCalledWith(task("T1", "ready").id);
  });
});
