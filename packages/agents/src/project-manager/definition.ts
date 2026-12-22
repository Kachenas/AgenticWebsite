/**
 * Project Manager agent definition (AGENTS.md §3, §4.1).
 *
 * Phase 2 runs the agent as a bounded structured-output call with no tools. Allowed tools
 * from AGENTS.md §4.1 are introduced with the tool registry (Phase 4).
 */
export const PROJECT_MANAGER_DEFINITION = {
  key: "project-manager",
  displayName: "Project Manager",
  role: "Converts a website brief into reviewable requirements and a delivery plan.",
  version: "1.2.0",
  /** v2 adds plan revision from reviewer feedback (Phase 3); v3 adds template selection (ADR-015). */
  promptVersion: "pm-brief-analysis-v3",
  allowedTools: [] as string[],
  limits: {
    /** Model calls per run: one generation plus at most this many repair attempts. */
    maxRepairAttempts: 1,
    /** After this many clarification rounds the agent must produce a plan with assumptions. */
    maxClarificationRounds: 2,
    maxQuestionsPerRound: 8,
    maxTasks: 60,
  },
  completionCriteria: [
    "Business goals are captured.",
    "Functional and non-functional requirements are distinguishable.",
    "Unknowns and assumptions are explicit.",
    "Every task has acceptance criteria.",
    "Task dependencies are valid and acyclic.",
    "An offered, approved website template is selected with a rationale.",
  ],
} as const;

export type ProjectManagerDefinition = typeof PROJECT_MANAGER_DEFINITION;
