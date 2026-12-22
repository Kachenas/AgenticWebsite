import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import TraceWaterfall from "./TraceWaterfall.vue";

const span = (
  spanId: string,
  parentSpanId: string | null,
  name: string,
  offset: number,
  ms: number,
  status = "ok",
) => ({
  traceId: "t".repeat(32),
  spanId,
  parentSpanId,
  name,
  kind: "internal" as const,
  status: status as "ok" | "error",
  statusMessage: status === "error" ? "command <b>denied</b>" : null,
  service: "atlas-api",
  startedAt: new Date(Date.parse("2026-12-22T12:00:00Z") + offset).toISOString(),
  durationMs: ms,
  attributes: { "atlas.tool_name": "<script>x</script>" },
  events: [],
});

describe("TraceWaterfall", () => {
  it("orders spans by start, indents children, and renders attributes as text", async () => {
    const wrapper = mount(TraceWaterfall, {
      props: {
        trace: {
          traceId: "t".repeat(32),
          spans: [
            span("c", "b", "tool workspace.read_file", 30, 10, "error"),
            span("a", null, "POST /tasks/:taskId/execute", 0, 100),
            span("b", "a", "agent.run full-stack-developer", 10, 80),
          ],
        },
      },
    });
    const rows = wrapper.findAll(".span-row");
    expect(rows.map((r) => r.attributes("data-span"))).toEqual([
      "POST /tasks/:taskId/execute",
      "agent.run full-stack-developer",
      "tool workspace.read_file",
    ]);
    const pad = (i: number) => rows[i]?.get(".span-name").attributes("style") ?? "";
    expect(pad(0)).toContain("padding-left: 0rem");
    expect(pad(2)).toContain("padding-left: 1.8rem");
    expect(rows[2]?.classes()).toContain("error");
    expect(rows[2]?.get(".span-bar").attributes("style")).toContain("left: 30%");

    await rows[2]?.get(".span-name").trigger("click");
    const details = wrapper.get(".span-attributes");
    expect(details.text()).toContain("<script>x</script>");
    expect(details.find("script").exists()).toBe(false);
    expect(details.find("b").exists()).toBe(false);
  });
});
