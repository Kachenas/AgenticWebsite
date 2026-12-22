import { describe, expect, it } from "vitest";

import {
  TASK_STATUSES,
  TASK_TRANSITIONS,
  completionEvidenceSchema,
  isAllowedTaskTransition,
  taskTransitionInputSchema,
} from "./index.js";

describe("task transitions", () => {
  it("defines every status and only targets known statuses", () => {
    expect(Object.keys(TASK_TRANSITIONS).sort()).toEqual([...TASK_STATUSES].sort());
    for (const targets of Object.values(TASK_TRANSITIONS)) {
      for (const t of targets) expect(TASK_STATUSES).toContain(t);
    }
  });

  it("treats completed and cancelled as terminal", () => {
    expect(TASK_TRANSITIONS.completed).toEqual([]);
    expect(TASK_TRANSITIONS.cancelled).toEqual([]);
  });

  it("does not allow skipping straight from pending to completed", () => {
    expect(isAllowedTaskTransition("pending", "completed")).toBe(false);
    expect(isAllowedTaskTransition("ready", "completed")).toBe(false);
    expect(isAllowedTaskTransition("in_progress", "completed")).toBe(true);
  });
});

describe("completion evidence", () => {
  it("requires at least one acceptance result", () => {
    expect(completionEvidenceSchema.safeParse({ acceptanceResults: [] }).success).toBe(false);
    expect(
      completionEvidenceSchema.safeParse({
        acceptanceResults: [{ criterion: "works", result: "pass", evidence: "test run #4" }],
      }).success,
    ).toBe(true);
  });

  it("rejects unknown fields in transition input", () => {
    expect(taskTransitionInputSchema.safeParse({ to: "ready", force: true }).success).toBe(false);
  });
});
