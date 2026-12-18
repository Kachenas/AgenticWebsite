import { fileURLToPath } from "node:url";

import { migrate } from "drizzle-orm/node-postgres/migrator";

import type { AtlasDatabase } from "./client.js";

/** Absolute path to the generated SQL migrations (works from `src/` and `dist/`). */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/**
 * Apply all pending migrations. Safe to run repeatedly: applied migrations are tracked in
 * `drizzle.__drizzle_migrations` and skipped.
 */
export async function runMigrations(db: AtlasDatabase): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
