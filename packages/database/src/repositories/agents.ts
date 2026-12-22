import { sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { agents } from "../schema/index.js";

export interface AgentDefinitionRecord {
  key: string;
  name: string;
  role: string;
  instructionsVersion: string;
  modelConfig: Record<string, unknown>;
  toolPolicy: Record<string, unknown>;
}

/**
 * Register (or update) an agent definition by its stable key. Called at startup so the
 * `agents` table reflects the deployed definition and version (AGENTS.md §11).
 */
export async function upsertAgent(
  executor: DbExecutor,
  definition: AgentDefinitionRecord,
): Promise<{ id: string }> {
  const [row] = await executor
    .insert(agents)
    .values(definition)
    .onConflictDoUpdate({
      target: agents.key,
      set: {
        name: definition.name,
        role: definition.role,
        instructionsVersion: definition.instructionsVersion,
        modelConfig: definition.modelConfig,
        toolPolicy: definition.toolPolicy,
        updatedAt: sql`now()`,
      },
    })
    .returning({ id: agents.id });
  if (!row) throw new Error("agent upsert returned no row");
  return row;
}
