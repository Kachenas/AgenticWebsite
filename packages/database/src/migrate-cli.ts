// CLI entry: `pnpm db:migrate`. Reads DATABASE_URL (loaded from the root `.env` by the script).
import { z } from "zod";

import { createDatabase } from "./client.js";
import { runMigrations } from "./migrate.js";

const env = z
  .object({ DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }) })
  .safeParse(process.env);

if (!env.success) {
  // Report the variable name only; never echo its value (it contains credentials).
  process.stderr.write("db:migrate: DATABASE_URL is missing or not a postgres:// URL.\n");
  process.exit(1);
}

const handle = createDatabase({
  connectionString: env.data.DATABASE_URL,
  maxConnections: 1,
  applicationName: "atlas-migrate",
});

try {
  await runMigrations(handle.db);
  process.stdout.write("db:migrate: migrations applied.\n");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`db:migrate: failed: ${message}\n`);
  process.exitCode = 1;
} finally {
  await handle.close();
}
