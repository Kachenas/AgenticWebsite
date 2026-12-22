import { z } from "zod";

import { agentRoleKeySchema } from "./project-manager.js";
import { acceptanceResultSchema } from "./task.js";

/**
 * Shared agent contract (AGENTS.md §3, §6). Definitions are validated at registry load; the
 * TypeScript shape alone is not a security boundary.
 */

/** Tool names from AGENTS.md §4 allowed-tool lists. The tool registry implements them (Phase 5+). */
export const TOOL_NAMES = [
  "project.get",
  "project.update",
  "document.create",
  "document.get",
  "artifact.create",
  "asset.search",
  "task.create",
  "task.update",
  "task.assign",
  "task.list",
  "approval.request",
  "workflow.get_status",
  "agent.get_status",
  "repository.read",
  "schema.validate",
  "workspace.list_files",
  "workspace.read_file",
  "workspace.write_file",
  "workspace.apply_patch",
  "workspace.execute_command",
  "workspace.run_tests",
  "workspace.git_status",
  "workspace.git_diff",
  "workspace.create_branch",
  "browser.open",
  "browser.run",
  "browser.screenshot",
  "browser.capture_trace",
  "api.test",
] as const;
export const toolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof toolNameSchema>;

export const agentLimitsSchema = z.strictObject({
  maxIterations: z.number().int().positive(),
  maxToolCalls: z.number().int().nonnegative(),
  timeoutSeconds: z.number().int().positive(),
  maxInputTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  maxEstimatedCostUsd: z.number().positive().optional(),
});

export const agentDefinitionSchema = z.strictObject({
  key: agentRoleKeySchema,
  displayName: z.string().min(1),
  role: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  /** Versioned prompt identifier; the prompt text lives with the definition in code. */
  promptVersion: z.string().min(1),
  systemInstructions: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  inputSchemaId: z.string().min(1),
  outputSchemaId: z.string().min(1),
  allowedTools: z.array(toolNameSchema),
  permissionPolicyId: z.string().min(1),
  limits: agentLimitsSchema,
  completionCriteria: z.array(z.string().min(1)).min(1),
  evaluationSuiteId: z.string().min(1),
  /** Whether Atlas can execute this agent yet (others are registered for ownership/handoffs). */
  executionEnabled: z.boolean(),
  /** Can this role modify project source code (PROJECT.md §6)? */
  canModifySource: z.boolean(),
});
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;

/** Public registry view (no system instructions). */
export const agentSummarySchema = agentDefinitionSchema
  .omit({ systemInstructions: true })
  .extend({ id: z.uuid().nullable() });
export type AgentSummary = z.infer<typeof agentSummarySchema>;

export const contextRefSchema = z.strictObject({
  type: z.enum(["document", "artifact", "task", "repository_path", "defect"]),
  idOrPath: z.string().min(1),
  /** Why this reference is included (e.g. "requirements", "dependency output of T2"). */
  purpose: z.string().min(1),
});
export type ContextRef = z.infer<typeof contextRefSchema>;

/** AGENTS.md §3 common input envelope plus the §6 handoff fields. */
export const agentTaskInputSchema = z.strictObject({
  projectId: z.uuid(),
  taskId: z.uuid(),
  agentRunId: z.uuid().nullable(),
  agentKey: agentRoleKeySchema,
  objective: z.string().min(1),
  contextRefs: z.array(contextRefSchema),
  constraints: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()).min(1),
  outputSchemaId: z.string(),
  permissionScope: z.strictObject({
    allowedTools: z.array(toolNameSchema),
    canModifySource: z.boolean(),
    permissionPolicyId: z.string(),
  }),
  timeoutSeconds: z.number().int().positive(),
  workspaceId: z.string().nullable(),
  correlationId: z.string(),
});
export type AgentTaskInput = z.infer<typeof agentTaskInputSchema>;

/** AGENTS.md §3 common output envelope; `deliverable` is the role-specific payload. */
export function agentTaskOutputSchema<T extends z.ZodType>(deliverable: T) {
  return z.strictObject({
    summary: z.string(),
    status: z.enum(["completed", "blocked", "needs_review", "failed"]),
    deliverable,
    deliverableRefs: z.array(z.string()),
    decisions: z.array(z.strictObject({ decision: z.string(), rationale: z.string() })),
    assumptions: z.array(z.string()),
    risks: z.array(z.string()),
    acceptanceResults: z.array(acceptanceResultSchema),
    followUpTasks: z.array(
      z.strictObject({
        title: z.string(),
        description: z.string(),
        suggestedRole: agentRoleKeySchema,
      }),
    ),
  });
}

export const agentKeyParamsSchema = z.strictObject({ agentKey: agentRoleKeySchema });
