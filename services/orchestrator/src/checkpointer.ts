import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";

/** Checkpoint tables live in their own schema, separate from Drizzle-managed tables (ADR-007). */
export const CHECKPOINT_SCHEMA = "langgraph";

export interface Checkpointer {
  saver: PostgresSaver;
  close(): Promise<void>;
}

/**
 * Create the LangGraph PostgreSQL checkpointer and apply its own migrations (`setup()`).
 * Atlas never hand-rolls a checkpoint format (ARCHITECTURE.md §6.2).
 */
export async function createCheckpointer(connectionString: string): Promise<Checkpointer> {
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    application_name: "atlas-checkpointer",
  });
  pool.on("error", () => {
    // Idle-client errors surface on the next query; avoid crashing the process here.
  });
  try {
    await pool.query(`create schema if not exists ${CHECKPOINT_SCHEMA}`);
    const saver = new PostgresSaver(pool, undefined, { schema: CHECKPOINT_SCHEMA });
    await saver.setup();
    return {
      saver,
      close: async () => {
        await pool.end();
      },
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
