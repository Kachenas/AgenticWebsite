import { defineConfig } from "drizzle-kit";

// `pnpm db:generate` only diffs the TypeScript schema against previous snapshots; no DB needed.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
