import { randomBytes } from "node:crypto";

import pg from "pg";

import { createDatabase, type DatabaseHandle } from "./client.js";
import { runMigrations } from "./migrate.js";

export const TEST_DATABASE_PREFIX = "atlas_test_";

export interface TestDatabase extends DatabaseHandle {
  name: string;
  connectionString: string;
  /** Close connections and drop the database created for this test run. */
  destroy(): Promise<void>;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Create an isolated, freshly migrated database for an integration test suite.
 *
 * `adminUrl` must point at a database the user can connect to with CREATEDB rights (the local
 * Compose `atlas` user is the owner). Only the uniquely named database created here is ever dropped.
 */
export async function createTestDatabase(adminUrl: string): Promise<TestDatabase> {
  const name = `${TEST_DATABASE_PREFIX}${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${quoteIdentifier(name)}`);
  } finally {
    await admin.end();
  }

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const connectionString = url.toString();

  const handle = createDatabase({
    connectionString,
    maxConnections: 5,
    applicationName: "atlas-test",
  });
  await runMigrations(handle.db);

  return {
    ...handle,
    name,
    connectionString,
    async destroy() {
      await handle.close();
      if (!name.startsWith(TEST_DATABASE_PREFIX)) {
        throw new Error(`refusing to drop non-test database ${name}`);
      }
      const cleanup = new pg.Client({ connectionString: adminUrl });
      await cleanup.connect();
      try {
        await cleanup.query(`drop database if exists ${quoteIdentifier(name)} with (force)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

/**
 * Resolve the admin connection string for integration tests from the environment.
 * `TEST_DATABASE_ADMIN_URL` overrides `DATABASE_URL`.
 */
export function resolveTestAdminUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env["TEST_DATABASE_ADMIN_URL"] ?? env["DATABASE_URL"];
  if (!url) {
    throw new Error(
      "Integration tests need DATABASE_URL (or TEST_DATABASE_ADMIN_URL). Copy .env.example to .env and run `docker compose up -d`.",
    );
  }
  return url;
}
