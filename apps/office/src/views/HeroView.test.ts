import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

const query: Record<string, string> = {};
vi.mock("vue-router", () => ({ useRoute: () => ({ query }) }));

const { default: HeroView } = await import("./HeroView.vue");

const mountView = async () => {
  const wrapper = mount(HeroView, {
    global: {
      stubs: {
        RouterLink: { props: ["to"], template: '<a :data-to="String(to)"><slot /></a>' },
        // The WebGL scene is exercised in the browser suite; here only the page around it.
        HolographicCharacter: {
          name: "HolographicCharacter",
          props: ["showPerf", "tier"],
          emits: ["state"],
          template: '<div data-testid="hero-stage" :data-perf="showPerf" :data-tier="tier" />',
        },
      },
    },
  });
  await flushPromises();
  return wrapper;
};

describe("HeroView", () => {
  it("shows the copy and links the call to action to the office", async () => {
    const wrapper = await mountView();
    // Whitespace collapsed, as browsers and screen readers do: the two lines stay separate words.
    expect(wrapper.find("h1").text().replace(/\s+/g, " ")).toBe(
      "Beyond Digital. Into Another Dimension.",
    );
    expect(wrapper.text()).toContain("Intelligence in motion");
    expect(wrapper.text()).toContain(
      "An evolving digital presence where intelligence, creativity, and technology converge.",
    );
    expect(wrapper.find('[data-testid="hero-cta"]').attributes("data-to")).toBe("/office");
    expect(wrapper.find("section").attributes("aria-labelledby")).toBe("hero-title");
  });

  it("explains when 3D is unavailable", async () => {
    const wrapper = await mountView();
    (
      wrapper.findComponent({ name: "HolographicCharacter" }).vm as {
        $emit: (e: string, v: string) => void;
      }
    ).$emit("state", "failed");
    await flushPromises();
    expect(wrapper.find(".hero-hint").text()).toContain("3D view unavailable");
  });

  it("passes ?perf and a valid ?tier through to the scene", async () => {
    query["perf"] = "";
    query["tier"] = "low";
    const wrapper = await mountView();
    const stage = wrapper.find('[data-testid="hero-stage"]');
    expect(stage.attributes("data-perf")).toBe("true");
    expect(stage.attributes("data-tier")).toBe("low");
    query["tier"] = "ultra";
    const other = await mountView();
    expect(other.find('[data-testid="hero-stage"]').attributes("data-tier")).toBeUndefined();
  });
});
