import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

import * as schema from "./schema/index.js";

export type AtlasSchema = typeof schema;
export type AtlasDatabase = NodePgDatabase<AtlasSchema>;

/** A database handle or an open transaction; repositories accept either. */
export type DbExecutor = AtlasDatabase | Parameters<Parameters<AtlasDatabase["transaction"]>[0]>[0];

export interface CreateDatabaseOptions {
  connectionString: string;
  /** Maximum pooled connections. */
  maxConnections?: number;
  /** Shown in `pg_stat_activity` to attribute connections. */
  applicationName?: string;
  /** Server-side statement timeout in milliseconds. */
  statementTimeoutMs?: number;
  /** Time to wait for a pooled connection in milliseconds. */
  connectionTimeoutMs?: number;
  /**
   * Receives errors emitted by idle pooled clients (e.g. the server restarted).
   * Without a listener, `pg` would crash the process.
   */
  onPoolError?: (error: Error) => void;
}

export interface DatabaseHandle {
  db: AtlasDatabase;
  /** Round-trip check used by readiness probes. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(options: CreateDatabaseOptions): DatabaseHandle {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.maxConnections ?? 10,
    application_name: options.applicationName ?? "atlas",
    statement_timeout: options.statementTimeoutMs ?? 15_000,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
  });

  pool.on("error", (error) => {
    options.onPoolError?.(error);
  });

  const db = drizzle(pool, { schema });
  let closed = false;

  return {
    db,
    async ping() {
      await pool.query("select 1");
    },
    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}
