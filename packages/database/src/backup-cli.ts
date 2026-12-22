// CLI entry: `pnpm db:backup` and `pnpm db:restore` (Phase 11). Reads DATABASE_URL and
// STORAGE_ROOT from the root `.env`. See docs/operations/backup-restore.md.
//
//   pnpm db:backup [-- --out <dir>] [--no-storage] [--no-workspaces]
//   pnpm db:restore -- <backupDir> --target <database> [--storage-dir <dir>] [--replace]
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { createBackup, restoreBackup } from "./backup.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const args = process.argv.slice(2).filter((a) => a !== "--");
const [command, ...rest] = args;
const flag = (name: string) => rest.includes(name);
const option = (name: string) => {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
};

const env = z
  .object({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    STORAGE_ROOT: z.string().default("./storage"),
    ATLAS_PG_CONTAINER: z.string().optional(),
  })
  .safeParse(process.env);
if (!env.success) {
  process.stderr.write("db backup: DATABASE_URL is missing or not a postgres:// URL.\n");
  process.exit(1);
}

/** The Compose PostgreSQL container, unless ATLAS_PG_CONTAINER names another. */
function container(): string {
  if (env.data?.ATLAS_PG_CONTAINER) return env.data.ATLAS_PG_CONTAINER;
  const id = execFileSync("docker", ["compose", "ps", "-q", "postgres"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  if (!id) throw new Error("The PostgreSQL container is not running (pnpm infra:up)");
  return id;
}

try {
  const databaseUrl = env.data.DATABASE_URL;
  if (command === "backup") {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir = path.resolve(
      REPO_ROOT,
      option("--out") ?? path.join("backups", `atlas-${stamp}`),
    );
    const manifest = await createBackup({
      databaseUrl,
      outDir,
      container: container(),
      ...(flag("--no-storage")
        ? {}
        : { storageRoot: path.resolve(REPO_ROOT, env.data.STORAGE_ROOT) }),
      includeWorkspaces: !flag("--no-workspaces"),
    });
    const rows = Object.values(manifest.rowCounts).reduce((a, b) => a + b, 0);
    process.stdout.write(
      `Backup written to ${outDir}: ${String(Object.keys(manifest.rowCounts).length)} tables, ${String(rows)} rows, storage ${manifest.storage.included ? "included" : "not included"}.\n`,
    );
  } else if (command === "restore") {
    const backupDir = rest.find(
      (a) => !a.startsWith("--") && a !== option("--target") && a !== option("--storage-dir"),
    );
    const target = option("--target");
    if (!backupDir || !target) {
      throw new Error(
        "usage: db:restore -- <backupDir> --target <database> [--storage-dir <dir>] [--replace]",
      );
    }
    const storageDir = option("--storage-dir");
    const result = await restoreBackup({
      databaseUrl,
      backupDir: path.resolve(REPO_ROOT, backupDir),
      container: container(),
      targetDatabase: target,
      replace: flag("--replace"),
      ...(storageDir ? { storageDir: path.resolve(REPO_ROOT, storageDir) } : {}),
    });
    process.stdout.write(
      `Restored into database ${target}; row counts match the backup (${String(Object.keys(result.rowCounts).length)} tables).\n`,
    );
  } else {
    throw new Error("usage: backup-cli <backup | restore>");
  }
} catch (error) {
  process.stderr.write(
    `db ${command ?? ""}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
