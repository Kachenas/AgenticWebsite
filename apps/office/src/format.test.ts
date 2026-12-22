import { describe, expect, it } from "vitest";

import { eventSummary, label } from "./format.js";

describe("eventSummary", () => {
  it("summarises transitions, first states, and reasons as plain text", () => {
    expect(eventSummary({ from: "ready", to: "in_progress" })).toBe("ready → in progress");
    expect(eventSummary({ from: null, to: "queued" })).toBe("→ queued");
    expect(eventSummary({ reason: "<script>x</script>" })).toBe("reason: <script>x</script>");
    expect(eventSummary({})).toBe("");
    expect(label("task.status_changed")).toBe("task · status changed");
  });
});
