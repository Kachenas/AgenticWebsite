import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { session } from "../state/session.js";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const WS = "00000000-0000-4000-8000-000000000401";

const workspace = (status: string, extra: Record<string, unknown> = {}) => ({
  id: WS,
  projectId: PROJECT,
  provider: "local-docker",
  externalId: "c1",
  status,
  image: "atlas-workspace:1",
  networkPolicy: "none",
  resourceLimits: {
    cpus: 1,
    memoryMb: 512,
    pidsLimit: 128,
    tmpfsMb: 64,
    diskLimitMb: 512,
    maxCommandSeconds: 30,
    maxOutputBytes: 16_384,
  },
  lastError: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  updatedAt: "2026-12-22T10:00:00.000Z",
  destroyedAt: null,
  filesPurgedAt: null,
  ...extra,
});

const workspaces = vi.fn<() => Promise<unknown[]>>();
const detail = vi.fn<() => Promise<unknown>>();
const destroyWorkspace = vi.fn<(id: string) => Promise<unknown>>(() => Promise.resolve({}));
const purgeWorkspace = vi.fn<(id: string, confirm: string) => Promise<unknown>>(() =>
  Promise.resolve({}),
);
vi.mock("../api/endpoints.js", () => ({
  api: {
    session: () => Promise.reject(new Error("not used")),
    workspaces: () => workspaces(),
    workspace: () => detail(),
    destroyWorkspace: (id: string) => destroyWorkspace(id),
    purgeWorkspace: (id: string, confirm: string) => purgeWorkspace(id, confirm),
  },
}));

const { default: WorkspacePanel } = await import("./WorkspacePanel.vue");

const mountPanel = async () => {
  const wrapper = mount(WorkspacePanel, { props: { projectId: PROJECT } });
  await flushPromises();
  return wrapper;
};
const has = (wrapper: Awaited<ReturnType<typeof mountPanel>>, id: string) =>
  wrapper.find(`[data-testid="${id}"]`).exists();

describe("WorkspacePanel", () => {
  beforeEach(() => {
    session.current = { user: { id: "owner", role: "owner" }, expiresAt: "2026-12-31T00:00:00Z" };
    destroyWorkspace.mockClear();
    purgeWorkspace.mockClear();
    detail.mockResolvedValue({ runtime: { state: "running", diskUsageBytes: 3_145_728 } });
  });

  it("shows the record with live container state", async () => {
    workspaces.mockResolvedValue([workspace("ready")]);
    const wrapper = await mountPanel();
    const text = wrapper.find(`[data-testid="workspace-${WS}"]`).text();
    expect(text).toContain("running");
    expect(text).toContain("3.0 MB of 512 MB");
    expect(text).toContain("none");
  });

  it("still shows the record when the container host cannot be asked", async () => {
    workspaces.mockResolvedValue([workspace("ready")]);
    detail.mockRejectedValue(new Error("docker unavailable"));
    const wrapper = await mountPanel();
    expect(wrapper.text()).toContain("state unavailable");
    expect(has(wrapper, "destroy-workspace")).toBe(true);
  });

  it("offers removal before deletion, and deletion only once the container is gone", async () => {
    const purged = { filesPurgedAt: "2026-12-23T10:00:00.000Z" };
    const cases = [
      ["ready", {}, { destroy: true, purge: false }],
      ["stopped", {}, { destroy: true, purge: false }],
      ["failed", {}, { destroy: true, purge: true }],
      ["destroyed", {}, { destroy: false, purge: true }],
      ["destroyed (files deleted)", purged, { destroy: false, purge: false }],
    ] as const;
    for (const [name, extra, expected] of cases) {
      workspaces.mockResolvedValue([workspace(name.split(" ")[0] ?? name, extra)]);
      const wrapper = await mountPanel();
      expect(
        { destroy: has(wrapper, "destroy-workspace"), purge: has(wrapper, "purge-workspace") },
        name,
      ).toEqual(expected);
      wrapper.unmount();
    }
  });

  it("removes the container after confirmation", async () => {
    workspaces.mockResolvedValue([workspace("ready")]);
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="destroy-workspace"]').trigger("click");
    expect(destroyWorkspace).not.toHaveBeenCalled();
    workspaces.mockResolvedValue([workspace("destroyed")]);
    await wrapper.find('[data-testid="confirm-destroy-workspace"]').trigger("click");
    await flushPromises();
    expect(destroyWorkspace).toHaveBeenCalledWith(WS);
    expect(wrapper.text()).toContain("The files are kept.");
    expect(has(wrapper, "purge-workspace")).toBe(true);
  });

  it("deletes files only after the workspace id is typed exactly", async () => {
    workspaces.mockResolvedValue([workspace("destroyed")]);
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="purge-workspace"]').trigger("click");
    const submit = wrapper.find('[data-testid="confirm-purge-workspace"]');
    expect(submit.attributes("disabled")).toBeDefined();

    await wrapper.find('[data-testid="purge-confirm-input"]').setValue(WS.slice(0, -1));
    expect(submit.attributes("disabled")).toBeDefined();

    await wrapper.find('[data-testid="purge-confirm-input"]').setValue(WS);
    expect(submit.attributes("disabled")).toBeUndefined();
    workspaces.mockResolvedValue([
      workspace("destroyed", { filesPurgedAt: "2026-12-23T10:00:00.000Z" }),
    ]);
    await wrapper.find('[data-testid="purge-form"]').trigger("submit");
    await flushPromises();
    expect(purgeWorkspace).toHaveBeenCalledWith(WS, WS);
    expect(wrapper.text()).toContain("Workspace files deleted.");
    expect(has(wrapper, "purge-workspace")).toBe(false);
  });

  it("shows why the API refused", async () => {
    workspaces.mockResolvedValue([workspace("ready")]);
    destroyWorkspace.mockRejectedValueOnce(
      new Error("An agent run is using this workspace; cancel it first"),
    );
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="destroy-workspace"]').trigger("click");
    await wrapper.find('[data-testid="confirm-destroy-workspace"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(".error").text()).toContain("cancel it first");
  });

  it("does not offer file deletion without the owner role", async () => {
    session.current = null;
    workspaces.mockResolvedValue([workspace("destroyed")]);
    const wrapper = await mountPanel();
    expect(has(wrapper, "purge-workspace")).toBe(false);
  });
});
