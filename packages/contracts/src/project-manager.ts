import { z } from "zod";

/**
 * Project Manager agent output (AGENTS.md §4.1).
 *
 * This is the *wire* schema sent to the model as a structured-output format, so it avoids
 * refinements and regex patterns that cannot be expressed in JSON Schema. Semantic rules
 * (unique ids, valid references, acyclic dependencies, kind/field consistency) are enforced
 * by `@atlas/agents` after parsing.
 */

/** Agent role keys from AGENTS.md §4. */
export const AGENT_ROLE_KEYS = [
  "project-manager",
  "ui-ux-designer",
  "software-architect",
  "full-stack-developer",
  "qa-engineer",
  "code-reviewer",
  "devops-engineer",
] as const;
export const agentRoleKeySchema = z.enum(AGENT_ROLE_KEYS);
export type AgentRoleKey = z.infer<typeof agentRoleKeySchema>;

export const clarificationQuestionSchema = z.strictObject({
  /** Stable id such as "Q1"; answers reference it. */
  id: z.string().describe('Stable id such as "Q1"'),
  question: z.string(),
  /** Why the answer matters for the plan. */
  reason: z.string(),
  priority: z.enum(["blocking", "important"]),
  /** A sensible default the user can accept; null when none is reasonable. */
  suggestedDefault: z.string().nullable(),
});
export type ClarificationQuestion = z.infer<typeof clarificationQuestionSchema>;

export const clarificationRequestSchema = z.strictObject({
  /** Facts stated in the brief, without embellishment. */
  knownFacts: z.array(z.string()),
  questions: z.array(clarificationQuestionSchema),
});
export type ClarificationRequest = z.infer<typeof clarificationRequestSchema>;

const requirementSourceSchema = z.enum(["brief", "clarification", "assumption"]);

export const functionalRequirementSchema = z.strictObject({
  id: z.string().describe('e.g. "FR-1"'),
  title: z.string(),
  description: z.string(),
  priority: z.enum(["must", "should", "could"]),
  source: requirementSourceSchema,
});

export const nonFunctionalRequirementSchema = z.strictObject({
  id: z.string().describe('e.g. "NFR-1"'),
  category: z.enum([
    "performance",
    "accessibility",
    "security",
    "privacy",
    "seo",
    "reliability",
    "maintainability",
    "compatibility",
    "content",
    "other",
  ]),
  description: z.string(),
  source: requirementSourceSchema,
});

export const assumptionSchema = z.strictObject({
  id: z.string().describe('e.g. "A-1"'),
  statement: z.string(),
  impactIfWrong: z.string(),
});

export const riskSchema = z.strictObject({
  id: z.string().describe('e.g. "R-1"'),
  description: z.string(),
  likelihood: z.enum(["low", "medium", "high"]),
  impact: z.enum(["low", "medium", "high"]),
  mitigation: z.string(),
});

export const milestoneSchema = z.strictObject({
  id: z.string().describe('e.g. "M1"'),
  title: z.string(),
  description: z.string(),
  deliverables: z.array(z.string()),
});

export const plannedTaskSchema = z.strictObject({
  id: z.string().describe('e.g. "T1"'),
  title: z.string(),
  description: z.string(),
  suggestedRole: agentRoleKeySchema,
  milestoneId: z.string(),
  /** Ids of tasks that must complete first. */
  dependsOn: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()),
});
export type PlannedTask = z.infer<typeof plannedTaskSchema>;

export const requirementsSchema = z.strictObject({
  goals: z.array(z.string()),
  targetAudience: z.array(z.string()),
  functional: z.array(functionalRequirementSchema),
  nonFunctional: z.array(nonFunctionalRequirementSchema),
  assumptions: z.array(assumptionSchema),
  exclusions: z.array(z.string()),
  risks: z.array(riskSchema),
  /** Non-blocking questions that remain open. */
  openQuestions: z.array(z.string()),
});
export type Requirements = z.infer<typeof requirementsSchema>;

export const projectPlanSchema = z.strictObject({
  milestones: z.array(milestoneSchema),
  tasks: z.array(plannedTaskSchema),
});
export type ProjectPlan = z.infer<typeof projectPlanSchema>;

/** Website template chosen for the plan from the offered catalog (ADR-015). */
export const templateChoiceSchema = z.strictObject({
  templateId: z.string().describe("Id of one of the offered templates"),
  /** Why this template fits the requirements, and any gaps it leaves. */
  rationale: z.string(),
});
export type TemplateChoice = z.infer<typeof templateChoiceSchema>;

export const PROJECT_MANAGER_OUTCOMES = ["clarification_needed", "plan"] as const;
export const projectManagerOutcomeSchema = z.enum(PROJECT_MANAGER_OUTCOMES);
export type ProjectManagerOutcome = z.infer<typeof projectManagerOutcomeSchema>;

/**
 * Root object returned by the model. Exactly one of `clarification` or (`requirements` and
 * `plan`) is non-null, matching `kind`. `template` is set with a plan when templates are offered.
 */
export const projectManagerOutputSchema = z.strictObject({
  kind: projectManagerOutcomeSchema,
  /** One-paragraph summary of the agent's understanding of the project. */
  summary: z.string(),
  clarification: clarificationRequestSchema.nullable(),
  requirements: requirementsSchema.nullable(),
  plan: projectPlanSchema.nullable(),
  template: templateChoiceSchema.nullable(),
});
export type ProjectManagerOutput = z.infer<typeof projectManagerOutputSchema>;
