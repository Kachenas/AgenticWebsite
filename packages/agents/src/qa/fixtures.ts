import type { TestPlan } from "@atlas/contracts";

/**
 * Offline sample plan (`AI_PROVIDER=fake`): one smoke case per criterion that loads the home
 * page, checks for console errors and failed requests, and takes a screenshot. Labelled
 * "[sample]"; it does not check the criteria themselves.
 */
export function sampleTestPlan(acceptanceCriteria: readonly string[]): TestPlan {
  return {
    summary: "[sample] Smoke test per criterion: the home page loads without errors.",
    cases: acceptanceCriteria.slice(0, 50).map((criterion, index) => ({
      key: `TC${String(index + 1)}`,
      title: `[sample] Home page loads cleanly (${criterion.slice(0, 120)})`,
      criterion,
      viewport: /responsive|mobile|tablet|small screen/i.test(criterion)
        ? ("mobile" as const)
        : ("desktop" as const),
      steps: [
        { action: "goto" as const, path: "/" },
        { action: "expectNoConsoleErrors" as const },
        { action: "expectNoFailedRequests" as const },
        { action: "screenshot" as const, name: "home" },
      ],
      severityIfFails: "major" as const,
    })),
    limitations: ["Sample plan from the offline provider: criteria are not individually verified."],
  };
}
