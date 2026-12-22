import { agentDefinitionSchema, type AgentDefinition, type AgentRoleKey } from "@atlas/contracts";

import { PROJECT_MANAGER_DEFINITION } from "./project-manager/definition.js";
import { PROJECT_MANAGER_SYSTEM_PROMPT } from "./project-manager/prompt.js";
import {
  CODE_REVIEWER_PROMPT,
  DEVOPS_ENGINEER_PROMPT,
  FULL_STACK_DEVELOPER_PROMPT,
  QA_ENGINEER_PROMPT,
  SOFTWARE_ARCHITECT_PROMPT,
  UI_UX_DESIGNER_PROMPT,
} from "./specialists/prompts.js";
import { SPECIALIST_OUTPUT_SCHEMAS } from "./specialists/deliverables.js";

export interface RegistryModelConfig {
  provider: string;
  model: string;
  /** Per-role provider/model, e.g. the Developer runs on a coding runtime (ADR-009). */
  overrides?: Partial<Record<AgentRoleKey, { provider: string; model: string }>>;
}

type DefinitionTemplate = Omit<AgentDefinition, "provider" | "model">;

/**
 * Agent roster (AGENTS.md §4, PROJECT.md §6). Every role is registered so plan tasks always have
 * an owner and handoffs can be built; `executionEnabled` marks roles Atlas can run today.
 */
const TEMPLATES: readonly DefinitionTemplate[] = [
  {
    key: "project-manager",
    displayName: PROJECT_MANAGER_DEFINITION.displayName,
    role: PROJECT_MANAGER_DEFINITION.role,
    version: PROJECT_MANAGER_DEFINITION.version,
    promptVersion: PROJECT_MANAGER_DEFINITION.promptVersion,
    systemInstructions: PROJECT_MANAGER_SYSTEM_PROMPT,
    inputSchemaId: "pm-brief-analysis-input.v3",
    outputSchemaId: "project-manager-output.v2",
    allowedTools: [
      "project.get",
      "project.update",
      "document.create",
      "document.get",
      "task.create",
      "task.update",
      "task.assign",
      "task.list",
      "approval.request",
      "workflow.get_status",
      "agent.get_status",
    ],
    permissionPolicyId: "planning-readonly-source.v1",
    limits: { maxIterations: 2, maxToolCalls: 0, timeoutSeconds: 1_800, maxOutputTokens: 32_000 },
    completionCriteria: [...PROJECT_MANAGER_DEFINITION.completionCriteria],
    evaluationSuiteId: "eval.project-manager.v1",
    executionEnabled: true,
    canModifySource: false,
  },
  {
    key: "ui-ux-designer",
    displayName: "UI/UX Designer",
    role: "Produces an implementable design specification aligned with approved requirements.",
    version: "1.0.0",
    promptVersion: "designer-spec-v1",
    systemInstructions: UI_UX_DESIGNER_PROMPT,
    inputSchemaId: "agent-task-input.v1",
    outputSchemaId: "design-output.v1",
    allowedTools: [
      "document.create",
      "document.get",
      "artifact.create",
      "asset.search",
      "approval.request",
    ],
    permissionPolicyId: "design-artifacts-only.v1",
    limits: { maxIterations: 10, maxToolCalls: 40, timeoutSeconds: 1_800, maxOutputTokens: 32_000 },
    completionCriteria: [
      "Every in-scope page is specified.",
      "Primary user journeys are covered.",
      "Responsive behavior is documented.",
      "Component states and interaction behavior are clear.",
      "Design tokens are consistent and machine-readable.",
      "Open questions are listed.",
    ],
    evaluationSuiteId: "eval.ui-ux-designer.v1",
    executionEnabled: false,
    canModifySource: false,
  },
  {
    key: "software-architect",
    displayName: "Software Architect",
    role: "Produces a proportionate technical design that supports the approved requirements.",
    version: "1.0.0",
    promptVersion: "architect-design-v1",
    systemInstructions: SOFTWARE_ARCHITECT_PROMPT,
    inputSchemaId: "agent-task-input.v1",
    outputSchemaId: "architecture-output.v1",
    allowedTools: [
      "document.create",
      "document.get",
      "repository.read",
      "schema.validate",
      "approval.request",
    ],
    permissionPolicyId: "architecture-artifacts-only.v1",
    limits: { maxIterations: 10, maxToolCalls: 40, timeoutSeconds: 1_800, maxOutputTokens: 32_000 },
    completionCriteria: [
      "Architecture fits the approved stack or proposes an ADR.",
      "Data entities and API contracts cover the requirements.",
      "Security and privacy considerations are listed.",
      "Material decisions are recorded as ADR proposals.",
    ],
    evaluationSuiteId: "eval.software-architect.v1",
    executionEnabled: false,
    canModifySource: false,
  },
  {
    key: "full-stack-developer",
    displayName: "Full-stack Developer",
    role: "Implements assigned tasks in the authorized project workspace.",
    version: "1.0.0",
    promptVersion: "developer-implement-v2",
    systemInstructions: FULL_STACK_DEVELOPER_PROMPT,
    inputSchemaId: "agent-task-input.v1",
    outputSchemaId: "developer-output.v1",
    allowedTools: [
      "workspace.list_files",
      "workspace.read_file",
      "workspace.write_file",
      "workspace.apply_patch",
      "workspace.execute_command",
      "workspace.run_tests",
      "workspace.git_status",
      "workspace.git_diff",
      "workspace.create_branch",
      "approval.request",
    ],
    permissionPolicyId: "workspace-scoped-source.v1",
    // Per-run spend cap (ADR-014), enforced by the coding runtime together with the remaining
    // project budget.
    limits: {
      maxIterations: 20,
      maxToolCalls: 100,
      timeoutSeconds: 1_800,
      maxEstimatedCostUsd: 5,
    },
    completionCriteria: [
      "Acceptance criteria are implemented.",
      "No unrelated files are changed.",
      "Relevant checks have been run.",
      "Diff is available for review.",
      "No secrets are added.",
    ],
    evaluationSuiteId: "eval.full-stack-developer.v1",
    executionEnabled: true,
    canModifySource: true,
  },
  {
    key: "qa-engineer",
    displayName: "QA Engineer",
    role: "Independently verifies acceptance criteria and reports reproducible defects.",
    version: "1.0.0",
    promptVersion: "qa-verify-v2",
    systemInstructions: QA_ENGINEER_PROMPT,
    inputSchemaId: "agent-task-input.v1",
    outputSchemaId: "qa-output.v1",
    allowedTools: [
      "workspace.read_file",
      "browser.open",
      "browser.run",
      "browser.screenshot",
      "browser.capture_trace",
      "api.test",
      "artifact.create",
      "task.create",
    ],
    permissionPolicyId: "qa-test-scope.v1",
    limits: { maxIterations: 20, maxToolCalls: 100, timeoutSeconds: 1_800 },
    completionCriteria: [
      "Every acceptance criterion has pass/fail/not-run status.",
      "Critical journeys are exercised.",
      "Failures have reproducible steps and evidence.",
      "Environment and test limitations are documented.",
    ],
    evaluationSuiteId: "eval.qa-engineer.v1",
    executionEnabled: true,
    canModifySource: false,
  },
  {
    key: "code-reviewer",
    displayName: "Code Reviewer",
    role: "Reviews changes for correctness, maintainability, security, and requirement alignment.",
    version: "1.0.0",
    promptVersion: "reviewer-diff-v1",
    systemInstructions: CODE_REVIEWER_PROMPT,
    inputSchemaId: "agent-task-input.v1",
    outputSchemaId: "review-output.v1",
    allowedTools: ["workspace.read_file", "workspace.git_diff", "document.get", "task.create"],
    permissionPolicyId: "review-readonly.v1",
    limits: { maxIterations: 10, maxToolCalls: 60, timeoutSeconds: 1_200 },
    completionCriteria: [
      "Findings are prioritized by severity with file/line references.",
      "Acceptance criteria coverage is assessed.",
      "A clear approve or revise recommendation is given.",
    ],
    evaluationSuiteId: "eval.code-reviewer.v1",
    executionEnabled: false,
    canModifySource: false,
  },
  {
    key: "devops-engineer",
    displayName: "DevOps Engineer",
    role: "Prepares reproducible build and deployment configuration within explicit permissions.",
    version: "1.0.0",
    promptVersion: "devops-prepare-v1",
    systemInstructions: DEVOPS_ENGINEER_PROMPT,
    inputSchemaId: "agent-task-input.v1",
    outputSchemaId: "devops-output.v1",
    allowedTools: [
      "workspace.read_file",
      "workspace.write_file",
      "workspace.execute_command",
      "approval.request",
    ],
    permissionPolicyId: "infra-config-only.v1",
    limits: { maxIterations: 15, maxToolCalls: 60, timeoutSeconds: 1_800 },
    completionCriteria: [
      "Build and environment configuration is reproducible.",
      "Health checks and a rollback procedure are documented.",
      "No production action was taken without approval.",
    ],
    evaluationSuiteId: "eval.devops-engineer.v1",
    executionEnabled: false,
    canModifySource: false,
  },
];

export interface AgentRegistry {
  list(): AgentDefinition[];
  get(key: AgentRoleKey): AgentDefinition;
}

/** Build the registry, validating every definition against the shared contract (fails fast). */
export function createAgentRegistry(models: RegistryModelConfig): AgentRegistry {
  const definitions = TEMPLATES.map((template) =>
    agentDefinitionSchema.parse({
      ...template,
      provider: models.overrides?.[template.key]?.provider ?? models.provider,
      model: models.overrides?.[template.key]?.model ?? models.model,
    }),
  );
  const byKey = new Map(definitions.map((d) => [d.key, d]));
  if (byKey.size !== definitions.length) throw new Error("duplicate agent keys in registry");
  for (const definition of definitions) {
    const outputKnown =
      definition.outputSchemaId === "project-manager-output.v2" ||
      definition.outputSchemaId in SPECIALIST_OUTPUT_SCHEMAS;
    if (!outputKnown) {
      throw new Error(
        `agent ${definition.key} references unknown output schema ${definition.outputSchemaId}`,
      );
    }
  }
  return {
    list: () => [...definitions],
    get: (key) => {
      const definition = byKey.get(key);
      if (!definition) throw new Error(`unknown agent ${key}`);
      return definition;
    },
  };
}
