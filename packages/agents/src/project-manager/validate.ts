import {
  projectManagerOutputSchema,
  type ClarificationRequest,
  type ProjectManagerOutput,
  type ProjectPlan,
  type Requirements,
  type TemplateChoice,
} from "@atlas/contracts";

import { PROJECT_MANAGER_DEFINITION } from "./definition.js";

export type ValidatedProjectManagerOutput =
  | { kind: "clarification_needed"; summary: string; clarification: ClarificationRequest }
  | {
      kind: "plan";
      summary: string;
      requirements: Requirements;
      plan: ProjectPlan;
      /** Null when no templates were offered. */
      template: TemplateChoice | null;
    };

export type ValidationResult =
  { ok: true; value: ValidatedProjectManagerOutput } | { ok: false; problems: string[] };

function duplicates(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dupes.add(id);
    seen.add(id);
  }
  return [...dupes];
}

/** Returns the ids of tasks that participate in a dependency cycle (Kahn's algorithm). */
export function findDependencyCycle(
  tasks: readonly { id: string; dependsOn: readonly string[] }[],
): string[] {
  const known = new Set(tasks.map((t) => t.id));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    indegree.set(task.id, 0);
  }
  for (const task of tasks) {
    for (const dep of new Set(task.dependsOn)) {
      if (!known.has(dep)) continue;
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1);
      dependents.set(dep, [...(dependents.get(dep) ?? []), task.id]);
    }
  }
  const queue = [...indegree].filter(([, n]) => n === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    visited++;
    for (const next of dependents.get(id) ?? []) {
      const n = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, n);
      if (n === 0) queue.push(next);
    }
  }
  if (visited === tasks.length) return [];
  return [...indegree].filter(([, n]) => n > 0).map(([id]) => id);
}

function validatePlan(requirements: Requirements, plan: ProjectPlan): string[] {
  const problems: string[] = [];
  const { limits } = PROJECT_MANAGER_DEFINITION;

  if (requirements.goals.length === 0) problems.push("requirements.goals must not be empty");
  if (requirements.functional.length === 0) {
    problems.push("requirements.functional must not be empty");
  }
  if (plan.milestones.length === 0) problems.push("plan.milestones must not be empty");
  if (plan.tasks.length === 0) problems.push("plan.tasks must not be empty");
  if (plan.tasks.length > limits.maxTasks) {
    problems.push(
      `plan.tasks has ${String(plan.tasks.length)} tasks; maximum is ${String(limits.maxTasks)}`,
    );
  }

  const idGroups: [string, string[]][] = [
    ["functional requirement", requirements.functional.map((r) => r.id)],
    ["non-functional requirement", requirements.nonFunctional.map((r) => r.id)],
    ["assumption", requirements.assumptions.map((a) => a.id)],
    ["risk", requirements.risks.map((r) => r.id)],
    ["milestone", plan.milestones.map((m) => m.id)],
    ["task", plan.tasks.map((t) => t.id)],
  ];
  for (const [label, ids] of idGroups) {
    for (const id of duplicates(ids)) problems.push(`duplicate ${label} id "${id}"`);
    if (ids.some((id) => id.trim() === "")) problems.push(`empty ${label} id`);
  }

  const milestoneIds = new Set(plan.milestones.map((m) => m.id));
  const taskIds = new Set(plan.tasks.map((t) => t.id));
  for (const task of plan.tasks) {
    if (!milestoneIds.has(task.milestoneId)) {
      problems.push(`task "${task.id}" references unknown milestone "${task.milestoneId}"`);
    }
    if (task.acceptanceCriteria.length === 0) {
      problems.push(`task "${task.id}" has no acceptance criteria`);
    }
    for (const dep of task.dependsOn) {
      if (dep === task.id) problems.push(`task "${task.id}" depends on itself`);
      else if (!taskIds.has(dep)) {
        problems.push(`task "${task.id}" depends on unknown task "${dep}"`);
      }
    }
  }

  const cycle = findDependencyCycle(plan.tasks);
  if (cycle.length > 0) {
    problems.push(`task dependencies contain a cycle involving: ${cycle.join(", ")}`);
  }
  return problems;
}

function validateClarification(clarification: ClarificationRequest): string[] {
  const problems: string[] = [];
  const max = PROJECT_MANAGER_DEFINITION.limits.maxQuestionsPerRound;
  if (clarification.questions.length === 0) {
    problems.push("clarification.questions must not be empty");
  }
  if (clarification.questions.length > max) {
    problems.push(
      `clarification has ${String(clarification.questions.length)} questions; maximum is ${String(max)}`,
    );
  }
  for (const id of duplicates(clarification.questions.map((q) => q.id))) {
    problems.push(`duplicate question id "${id}"`);
  }
  for (const q of clarification.questions) {
    if (q.id.trim() === "" || q.id.length > 32) problems.push(`invalid question id "${q.id}"`);
  }
  return problems;
}

function validateTemplate(
  template: TemplateChoice | null,
  templateIds: readonly string[] | undefined,
): string[] {
  if (templateIds === undefined) return [];
  if (templateIds.length === 0) {
    return template === null ? [] : ["no templates were offered: template must be null"];
  }
  if (template === null) {
    return [`template is required: choose one of ${templateIds.join(", ")}`];
  }
  const problems: string[] = [];
  if (!templateIds.includes(template.templateId)) {
    problems.push(
      `template.templateId "${template.templateId}" is not an offered template; choose one of ${templateIds.join(", ")}`,
    );
  }
  if (template.rationale.trim() === "") problems.push("template.rationale must not be empty");
  return problems;
}

/**
 * Parse and validate raw model output. Returns problems phrased so they can be sent back to
 * the model in a repair request.
 *
 * `templateIds` are the templates offered in the prompt (ADR-015): a plan must choose one of
 * them. When undefined, no template was offered and the field is not checked.
 */
export function validateProjectManagerOutput(
  text: string,
  options: { planRequired: boolean; templateIds?: readonly string[] },
): ValidationResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, problems: ["response is not valid JSON"] };
  }

  const parsed = projectManagerOutputSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues
        .slice(0, 20)
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
    };
  }

  const output: ProjectManagerOutput = parsed.data;
  if (output.summary.trim() === "") return { ok: false, problems: ["summary must not be empty"] };

  if (output.kind === "clarification_needed") {
    if (options.planRequired) {
      return {
        ok: false,
        problems: [
          'the clarification limit has been reached: kind must be "plan", with unknowns recorded as assumptions',
        ],
      };
    }
    if (
      !output.clarification ||
      output.requirements !== null ||
      output.plan !== null ||
      output.template !== null
    ) {
      return {
        ok: false,
        problems: [
          'kind "clarification_needed" requires "clarification" set and "requirements", "plan", and "template" null',
        ],
      };
    }
    const problems = validateClarification(output.clarification);
    return problems.length > 0
      ? { ok: false, problems }
      : {
          ok: true,
          value: {
            kind: output.kind,
            summary: output.summary,
            clarification: output.clarification,
          },
        };
  }

  if (!output.requirements || !output.plan || output.clarification !== null) {
    return {
      ok: false,
      problems: ['kind "plan" requires "requirements" and "plan" set and "clarification" null'],
    };
  }
  const problems = [
    ...validatePlan(output.requirements, output.plan),
    ...validateTemplate(output.template, options.templateIds),
  ];
  return problems.length > 0
    ? { ok: false, problems }
    : {
        ok: true,
        value: {
          kind: output.kind,
          summary: output.summary,
          requirements: output.requirements,
          plan: output.plan,
          template: options.templateIds === undefined ? null : output.template,
        },
      };
}
