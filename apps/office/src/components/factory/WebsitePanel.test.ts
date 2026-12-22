import type { DeliveryDetail, ProjectTemplate, TemplateSummary } from "@atlas/contracts";
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const WORKSPACE = "00000000-0000-4000-8000-000000000010";
const DELIVERY = "00000000-0000-4000-8000-000000000020";
const ARTIFACT = "00000000-0000-4000-8000-000000000030";
const now = new Date().toISOString();

const summary = (id: string, selectable: boolean): TemplateSummary => ({
  id,
  version: "1.0.0",
  name: id === "vue-node" ? "Vue site with Node API" : "Vue site with Laravel API",
  description: "d",
  status: selectable ? "approved" : "experimental",
  stack: { frontend: "Vue 3", backend: "Node.js" },
  capabilities: ["contact-form"],
  suitableFor: ["forms"],
  notSuitableFor: [],
  requirements: { toolchains: ["node"], network: !selectable },
  customizationPaths: ["src/content/**"],
  checks: [{ id: "build", title: "Build the site" }],
  previewInstructions: ["npm run preview"],
  knownLimitations: ["No email notifications."],
  contentHash: "a".repeat(64),
  fileCount: 32,
  availability: selectable
    ? { available: true, reasons: [] }
    : { available: false, reasons: ["The workspace image does not provide php"] },
  selectable,
});

const projectTemplate: ProjectTemplate = {
  projectId: PROJECT,
  selection: {
    templateId: "vue-node",
    templateVersion: "1.0.0",
    rationale: "FR-2 needs an inquiry form <b>posted</b> to a server.",
    selectedAt: now,
  },
  template: summary("vue-node", true),
  workspaceId: WORKSPACE,
  scaffold: {
    templateId: "vue-node",
    templateVersion: "1.0.0",
    contentHash: "a".repeat(64),
    commit: "1234567890abcdef1234567890abcdef12345678",
    treeHash: "b".repeat(40),
    fileCount: 33,
    scaffoldedAt: now,
    checks: [
      {
        id: "build",
        title: "Build the site",
        status: "passed",
        exitCode: 0,
        durationMs: 300,
        outputExcerpt: "Built dist",
        reason: null,
      },
    ],
  },
};

const delivery: DeliveryDetail = {
  id: DELIVERY,
  projectId: PROJECT,
  taskId: null,
  workspaceId: WORKSPACE,
  branch: "main",
  head: "abcdef0123456789abcdef0123456789abcdef01",
  templateId: "vue-node",
  status: "ready",
  checksPassed: false,
  packageArtifactId: ARTIFACT,
  reportDocumentId: null,
  previewUrl: null,
  error: null,
  createdAt: now,
  completedAt: now,
  report: null,
};
delivery.report = {
  deliveryId: DELIVERY,
  project: { id: PROJECT, name: "Hotel" },
  generatedAt: now,
  source: {
    branch: "main",
    head: delivery.head ?? "",
    taskId: null,
    fileCount: 33,
    archiveBytes: 1000,
    archiveSha256: "c".repeat(64),
  },
  template: {
    id: "vue-node",
    version: "1.0.0",
    contentHash: "a".repeat(64),
    files: { base: 30, modifiedBase: ["src/App.js"], removedBase: [], customized: [], added: [] },
  },
  checks: [
    {
      id: "test",
      title: "API tests",
      status: "failed",
      exitCode: 1,
      durationMs: 10,
      outputExcerpt: "",
      reason: null,
    },
  ],
  qa: { reportDocumentId: null, passed: null, acceptance: [], openDefects: 0 },
  documents: [],
  preview: { instructions: ["Run npm run preview"], localUrl: null },
  knownLimitations: ["This package delivers main. <script>alert(1)</script>"],
  packageContents: ["README.md"],
};

vi.mock("../../api/endpoints.js", () => ({
  api: {
    projectTemplate: () => Promise.resolve(projectTemplate),
    deliveries: () => Promise.resolve([delivery]),
    delivery: () => Promise.resolve(delivery),
    templates: () => Promise.resolve([summary("vue-node", true), summary("vue-laravel", false)]),
    artifactUrl: (id: string) => `/api/artifacts/${id}/content`,
  },
}));

const { default: WebsitePanel } = await import("./WebsitePanel.vue");
const { default: TemplatesView } = await import("../../views/TemplatesView.vue");

function router() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:any(.*)", component: { template: "<div />" } }],
  });
}

describe("WebsitePanel", () => {
  it("shows the approved template, scaffold checks, and delivery reports as text", async () => {
    const wrapper = mount(WebsitePanel, {
      props: { projectId: PROJECT },
      global: { plugins: [router()] },
    });
    await vi.waitFor(async () => {
      await flushPromises();
      expect(wrapper.find('[data-testid="selected-template"]').exists()).toBe(true);
    });
    const selected = wrapper.get('[data-testid="selected-template"]');
    expect(selected.text()).toContain("Vue site with Node API");
    expect(selected.text()).toContain("<b>posted</b>");
    expect(wrapper.get('[data-testid="scaffold"]').text()).toContain("1234567");
    expect(wrapper.get('[data-testid="deliveries"]').text()).toContain("checks failed");

    await wrapper.get('[data-testid="deliveries"] button').trigger("click");
    await flushPromises();
    const detail = wrapper.get('[data-testid="delivery-detail"]');
    expect(detail.get('[data-testid="package-link"]').attributes("href")).toBe(
      `/api/artifacts/${ARTIFACT}/content`,
    );
    expect(detail.text()).toContain("1 base file(s) changed");
    // Report text is rendered as text, never as HTML.
    expect(wrapper.get('[data-testid="limitations"]').html()).toContain("&lt;script&gt;");
    expect(wrapper.find("script").exists()).toBe(false);
  });
});

describe("TemplatesView", () => {
  it("lists templates with why unavailable ones cannot be selected", async () => {
    const wrapper = mount(TemplatesView, { global: { plugins: [router()] } });
    await vi.waitFor(async () => {
      await flushPromises();
      expect(wrapper.find('[data-testid="template-vue-laravel"]').exists()).toBe(true);
    });
    expect(wrapper.get('[data-testid="template-vue-node"]').text()).toContain("selectable");
    const laravel = wrapper.get('[data-testid="template-vue-laravel"]').text();
    expect(laravel).toContain("experimental");
    expect(laravel).toContain("does not provide php");
  });
});
