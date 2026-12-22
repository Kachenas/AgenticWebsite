import type { TestCaseResult, TestPlan } from "@atlas/contracts";
import { describe, expect, it } from "vitest";

import { defectCriterion, describeStep, evaluateCriteria } from "./service.js";

const criteria = ["Rooms are listed", "Inquiry form submits", "Gallery opens", "Admin area works"];
const plan: TestPlan = {
  summary: "s",
  limitations: [],
  cases: [
    {
      key: "TC1",
      title: "Rooms",
      criterion: criteria[0]!,
      viewport: "desktop",
      steps: [{ action: "goto", path: "/" }],
      severityIfFails: "major",
    },
    {
      key: "TC2",
      title: "Rooms mobile",
      criterion: criteria[0]!,
      viewport: "mobile",
      steps: [{ action: "goto", path: "/" }],
      severityIfFails: "major",
    },
    {
      key: "TC3",
      title: "Form",
      criterion: criteria[1]!,
      viewport: "desktop",
      steps: [{ action: "goto", path: "/contact" }],
      severityIfFails: "critical",
    },
    {
      key: "TC4",
      title: "Gallery",
      criterion: criteria[2]!,
      viewport: "desktop",
      steps: [{ action: "goto", path: "/gallery" }],
      severityIfFails: "minor",
    },
  ],
};
const result = (
  key: string,
  status: TestCaseResult["status"],
  error: string | null = null,
): TestCaseResult => ({
  key,
  status,
  failedStep: status === "failed" ? 0 : null,
  error,
  durationMs: 10,
  finalPath: "/",
  screenshots: [],
  trace: null,
  consoleErrors: [],
  failedRequests: [],
});

describe("evaluateCriteria", () => {
  it("derives pass, fail, and not_run from browser results only", () => {
    const results = new Map([
      ["TC1", result("TC1", "passed")],
      ["TC2", result("TC2", "passed")],
      ["TC3", result("TC3", "failed", 'Expected the button "Send" to be visible')],
      ["TC4", result("TC4", "error", "browser crashed")],
    ]);
    const evaluated = evaluateCriteria(criteria, plan, results, (k) => `evidence ${k}`);
    expect(evaluated.map((r) => r.result)).toEqual(["pass", "fail", "not_run", "not_run"]);
    expect(evaluated[0]?.evidence).toMatch(/TC1 passed.*TC2 passed \(1 steps, mobile\)/);
    expect(evaluated[1]?.evidence).toMatch(/TC3 failed at step 1: Expected the button "Send"/);
    expect(evaluated[2]?.evidence).toMatch(/could not run: browser crashed/);
    expect(evaluated[3]?.evidence).toMatch(/No test case/);
  });

  it("fails a criterion when any of its cases fails, and never passes a missing result", () => {
    const evaluated = evaluateCriteria(
      criteria.slice(0, 1),
      plan,
      new Map([["TC1", result("TC1", "passed")]]),
      () => "",
    );
    expect(evaluated[0]?.result).toBe("not_run");
    const mixed = new Map([
      ["TC1", result("TC1", "passed")],
      ["TC2", result("TC2", "failed", "layout overflow")],
    ]);
    expect(evaluateCriteria(criteria.slice(0, 1), plan, mixed, () => "")[0]?.result).toBe("fail");
  });
});

describe("defect wording", () => {
  it("describes steps for reproduction and names the defect criterion", () => {
    expect(describeStep({ action: "click", target: { role: "button", name: "Book now" } })).toBe(
      'Click the button "Book now"',
    );
    expect(describeStep({ action: "fill", target: { label: "Email" }, value: "a@b.c" })).toBe(
      'Fill the field labelled "Email" with "a@b.c"',
    );
    expect(describeStep({ action: "expectNoConsoleErrors" })).toBe(
      "The browser console shows no errors",
    );
    expect(defectCriterion({ key: "TC3", title: "Form" })).toBe("QA test case TC3 passes: Form");
  });
});
