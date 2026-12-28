import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { session } from "../state/session.js";

const worker = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `worker ${id}`,
  host: "ip-10-0-1-5",
  version: "1.0.0",
  capabilities: ["developer_run", "qa_run"],
  status,
  freshness: "fresh",
  activeJobs: 1,
  registeredAt: "2026-12-22T10:00:00.000Z",
  lastSeenAt: "2026-12-22T10:00:00.000Z",
  ...extra,
});

const workers = vi.fn<() => Promise<unknown>>();
const setWorkerStatus = vi.fn<(id: string, status: string) => Promise<unknown>>(() =>
  Promise.resolve({}),
);
vi.mock("../api/endpoints.js", () => ({
  api: {
    session: () => Promise.reject(new Error("not used")),
    workers: () => workers(),
    setWorkerStatus: (id: string, status: string) => setWorkerStatus(id, status),
  },
}));

const { default: WorkersView } = await import("./WorkersView.vue");

const mountView = async () => {
  const wrapper = mount(WorkersView);
  await flushPromises();
  return wrapper;
};

describe("WorkersView", () => {
  beforeEach(() => {
    session.current = { user: { id: "owner", role: "owner" }, expiresAt: "2026-12-31T00:00:00Z" };
    setWorkerStatus.mockClear();
  });

  it("explains inline mode when no queue is in use", async () => {
    workers.mockResolvedValue({ items: [], queue: null });
    const wrapper = await mountView();
    expect(wrapper.find('[data-testid="inline-mode"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("No worker has registered.");
  });

  it("shows queue counts and only the actions each worker's status allows", async () => {
    workers.mockResolvedValue({
      items: [
        worker("a", "active"),
        worker("b", "draining"),
        worker("c", "disabled"),
        worker("d", "stopped", { freshness: "stale" }),
      ],
      queue: { developer_run: { waiting: 2, active: 1, delayed: 0, failed: 3 } },
    });
    const wrapper = await mountView();
    expect(wrapper.find('[data-testid="queue"]').text()).toContain("developer run");
    const actions = (id: string) => ({
      disable: wrapper.find(`[data-testid="worker-${id}"] [data-testid="disable-worker"]`).exists(),
      enable: wrapper.find(`[data-testid="worker-${id}"] [data-testid="enable-worker"]`).exists(),
    });
    expect(actions("a")).toEqual({ disable: true, enable: false });
    expect(actions("b")).toEqual({ disable: true, enable: false });
    expect(actions("c")).toEqual({ disable: false, enable: true });
    expect(actions("d")).toEqual({ disable: false, enable: false });
  });

  it("disables after confirmation and re-enables", async () => {
    workers.mockResolvedValue({ items: [worker("a", "active")], queue: {} });
    const wrapper = await mountView();
    await wrapper.find('[data-testid="disable-worker"]').trigger("click");
    expect(setWorkerStatus).not.toHaveBeenCalled();
    workers.mockResolvedValue({ items: [worker("a", "disabled")], queue: {} });
    await wrapper.find('[data-testid="confirm-disable-worker"]').trigger("click");
    await flushPromises();
    expect(setWorkerStatus).toHaveBeenCalledWith("a", "disabled");
    expect(wrapper.text()).toContain("takes no new jobs");

    workers.mockResolvedValue({ items: [worker("a", "active")], queue: {} });
    await wrapper.find('[data-testid="enable-worker"]').trigger("click");
    await flushPromises();
    expect(setWorkerStatus).toHaveBeenLastCalledWith("a", "active");
  });

  it("shows a refusal from the API", async () => {
    workers.mockResolvedValue({ items: [worker("a", "disabled")], queue: {} });
    setWorkerStatus.mockRejectedValueOnce(new Error("Only the owner can do this"));
    const wrapper = await mountView();
    await wrapper.find('[data-testid="enable-worker"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(".error").text()).toContain("Only the owner");
  });

  it("offers no actions without the owner role", async () => {
    session.current = null;
    workers.mockResolvedValue({ items: [worker("a", "active")], queue: {} });
    const wrapper = await mountView();
    expect(wrapper.find('[data-testid="disable-worker"]').exists()).toBe(false);
  });
});
