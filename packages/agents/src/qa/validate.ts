import { testPlanSchema, type TestPlan } from "@atlas/contracts";

export type TestPlanValidation =
  { ok: true; value: TestPlan; uncovered: string[] } | { ok: false; problems: string[] };

/**
 * Parse and check a test plan: schema, unique keys, criteria copied exactly, every open defect's
 * case kept. Uncovered criteria are allowed (reported as not_run) but returned for the repair
 * prompt and the report.
 */
export function validateTestPlan(
  raw: unknown,
  context: { acceptanceCriteria: readonly string[]; requiredCaseKeys: readonly string[] },
): TestPlanValidation {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, problems: ["The response is not valid JSON"] };
    }
  }
  const parsed = testPlanSchema.safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues
        .slice(0, 10)
        .map((i) => `${i.path.join(".") || "plan"}: ${i.message}`),
    };
  }
  const plan = parsed.data;
  const problems: string[] = [];
  const keys = new Set<string>();
  const criteria = new Set(context.acceptanceCriteria);
  for (const testCase of plan.cases) {
    if (keys.has(testCase.key)) problems.push(`Case key ${testCase.key} is used more than once`);
    keys.add(testCase.key);
    if (!criteria.has(testCase.criterion)) {
      problems.push(
        `Case ${testCase.key}: criterion must be copied exactly from the acceptance criteria`,
      );
    }
    if (testCase.steps[0]?.action !== "goto")
      problems.push(`Case ${testCase.key}: the first step must be goto`);
  }
  for (const key of context.requiredCaseKeys) {
    if (!keys.has(key)) problems.push(`Case ${key} verifies an open defect and must be kept`);
  }
  if (problems.length > 0) return { ok: false, problems };
  const covered = new Set(plan.cases.map((c) => c.criterion));
  return {
    ok: true,
    value: plan,
    uncovered: context.acceptanceCriteria.filter((c) => !covered.has(c)),
  };
}
