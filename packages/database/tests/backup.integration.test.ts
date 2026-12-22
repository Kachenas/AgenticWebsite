import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createBackup, restoreBackup, tableRowCounts } from "../src/backup.js";
import { createProjectRepository } from "../src/index.js";
import { createTestDatabase, resolveTestAdminUrl, type TestDatabase } from "../src/testing.js";

/**
 * Backup and restore round trip (Phase 11) against the Compose PostgreSQL container: a migrated
 * database with data is dumped, restored into a new database, and compared row for row.
 */

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const adminUrl = resolveTestAdminUrl();
const restoredName = `atlas_test_restore_${String(Date.now())}`;

let testDb: TestDatabase;
let scratch: string;
let container: string;

function withDatabase(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

beforeAll(async () => {
  container =
    process.env["ATLAS_PG_CONTAINER"] ??
    execFileSync("docker", ["compose", "ps", "-q", "postgres"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
  testDb = await createTestDatabase(adminUrl);
  scratch = await mkdtemp(path.join(tmpdir(), "atlas-backup-"));
  const projects = createProjectRepository(testDb.db);
  for (const name of ["Hotel", "Café", "Studio"]) {
    await projects.create({ name }, { actor: { type: "user", id: "u" }, correlationId: "c" });
  }
});

afterAll(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`drop database if exists ${pg.escapeIdentifier(restoredName)} with (force)`);
  await admin.end();
  await testDb.destroy();
  await rm(scratch, { recursive: true, force: true });
});

describe("backup and restore", () => {
  it("round-trips the database and storage, verified by checksums and row counts", async () => {
    const storage = path.join(scratch, "storage");
    await mkdir(path.join(storage, "projects", "p1"), { recursive: true });
    await writeFile(path.join(storage, "projects", "p1", "plan.json"), '{"ok":true}');
    await mkdir(path.join(storage, "tmp"), { recursive: true });
    await writeFile(path.join(storage, "tmp", "scratch.txt"), "not backed up");

    const backupDir = path.join(scratch, "backup");
    const manifest = await createBackup({
      databaseUrl: testDb.connectionString,
      outDir: backupDir,
      container,
      storageRoot: storage,
    });
    expect(manifest.rowCounts["projects"]).toBe(3);
    expect(manifest.rowCounts["audit_logs"]).toBe(3);
    expect(manifest.database.migrations).toBeGreaterThanOrEqual(10);
    expect(Object.keys(manifest.files).sort()).toEqual(["database.dump", "storage.tar.gz"]);

    // A non-empty target is never overwritten without --replace.
    await expect(
      restoreBackup({
        databaseUrl: adminUrl,
        backupDir,
        container,
        targetDatabase: new URL(testDb.connectionString).pathname.slice(1),
      }),
    ).rejects.toThrow(/already has tables/);

    const restoredStorage = path.join(scratch, "restored-storage");
    const result = await restoreBackup({
      databaseUrl: adminUrl,
      backupDir,
      container,
      targetDatabase: restoredName,
      storageDir: restoredStorage,
    });
    expect(result.rowCounts).toEqual(manifest.rowCounts);
    expect(await tableRowCounts(withDatabase(adminUrl, restoredName))).toEqual(
      await tableRowCounts(testDb.connectionString),
    );
    expect(await readFile(path.join(restoredStorage, "projects", "p1", "plan.json"), "utf8")).toBe(
      '{"ok":true}',
    );
    await expect(readFile(path.join(restoredStorage, "tmp", "scratch.txt"))).rejects.toThrow();

    // The restored database is a working Atlas database.
    const client = new pg.Client({ connectionString: withDatabase(adminUrl, restoredName) });
    await client.connect();
    const names = await client.query<{ name: string }>("select name from projects order by name");
    await client.end();
    expect(names.rows.map((r) => r.name)).toEqual(["Café", "Hotel", "Studio"]);
  });

  it("refuses a backup whose files were altered", async () => {
    const backupDir = path.join(scratch, "tampered");
    await createBackup({ databaseUrl: testDb.connectionString, outDir: backupDir, container });
    await writeFile(path.join(backupDir, "database.dump"), "corrupted");
    await expect(
      restoreBackup({
        databaseUrl: adminUrl,
        backupDir,
        container,
        targetDatabase: `${restoredName}_x`,
      }),
    ).rejects.toThrow(/does not match its checksum/);
  });
});
