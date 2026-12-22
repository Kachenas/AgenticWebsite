import type { AgentRegistry } from "@atlas/agents";
import { upsertAgent, type DbExecutor } from "@atlas/database";

/**
 * Register every agent definition in the `agents` table (AGENTS.md §11: record the deployed
 * version of each definition). Returns agent ids by key.
 */
export async function registerAgents(
  executor: DbExecutor,
  registry: AgentRegistry,
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const definition of registry.list()) {
    const { id } = await upsertAgent(executor, {
      key: definition.key,
      name: definition.displayName,
      role: definition.role,
      instructionsVersion: definition.promptVersion,
      modelConfig: {
        provider: definition.provider,
        model: definition.model,
        definitionVersion: definition.version,
        executionEnabled: definition.executionEnabled,
        limits: definition.limits,
      },
      toolPolicy: {
        allowedTools: definition.allowedTools,
        permissionPolicyId: definition.permissionPolicyId,
        canModifySource: definition.canModifySource,
      },
    });
    ids.set(definition.key, id);
  }
  return ids;
}
