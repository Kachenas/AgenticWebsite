import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import pg from "pg";

/**
 * Backup and restore (Phase 11). A backup is a directory:
 *
 *   database.dump   pg_dump custom format (no owners or privileges)
 *   storage.tar.gz  documents, artifacts, and workspaces (optional)
 *   manifest.json   versions, checksums, and row counts per table
 *
 * pg_dump and pg_restore run inside the PostgreSQL container (`docker exec`), so their version
 * always matches the server and no password is passed on a command line (the container's local
 * socket is used). Restores never overwrite a non-empty database unless `replace` is set, and are
 * verified against the manifest's row counts.
 */

const run = promisify(execFile);

export interface BackupManifest {
  format: "atlas-backup.v1";
  createdAt: string;
  database: { name: string; serverVersion: string; migrations: number };
  files: Record<string, { bytes: number; sha256: string }>;
  rowCounts: Record<string, number>;
  storage: { included: boolean; excluded: string[] };
}

export interface BackupOptions {
  databaseUrl: string;
  outDir: string;
  /** PostgreSQL container name or id. */
  container: string;
  /** Storage root to archive; omitted means a database-only backup. */
  storageRoot?: string;
  includeWorkspaces?: boolean;
}

export interface RestoreOptions {
  /** Admin connection used to create the target database. */
  databaseUrl: string;
  backupDir: string;
  container: string;
  targetDatabase: string;
  /** Drop and recreate the target if it exists and is not empty. Destructive. */
  replace?: boolean;
  /** Where to extract storage.tar.gz; must not exist or be empty. */
  storageDir?: string;
}

function databaseName(url: string): { name: string; user: string } {
  const parsed = new URL(url);
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  const user = decodeURIComponent(parsed.username);
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(name) || !/^[A-Za-z0-9_-]{1,63}$/.test(user)) {
    throw new Error("DATABASE_URL must name a database and user (letters, digits, _ and -)");
  }
  return { name, user };
}

function withDatabase(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** Exact row counts of every table in the public schema. */
export async function tableRowCounts(databaseUrl: string): Promise<Record<string, number>> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const tables = await client.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name",
    );
    const counts: Record<string, number> = {};
    for (const { table_name } of tables.rows) {
      const result = await client.query<{ n: string }>(
        `select count(*)::text as n from public.${pg.escapeIdentifier(table_name)}`,
      );
      counts[table_name] = Number(result.rows[0]?.n ?? 0);
    }
    return counts;
  } finally {
    await client.end();
  }
}

/** Run a command in the database container, streaming stdout to a file or stdin from one. */
function dockerExec(
  container: string,
  argv: string[],
  io: { stdoutFile?: string; stdinFile?: string },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["exec", ...(io.stdinFile ? ["--interactive"] : []), container, ...argv],
      { stdio: [io.stdinFile ? "pipe" : "ignore", io.stdoutFile ? "pipe" : "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4_000);
    });
    const streams: Promise<void>[] = [];
    if (io.stdoutFile && child.stdout) {
      streams.push(pipeline(child.stdout, createWriteStream(io.stdoutFile, { mode: 0o600 })));
    }
    if (io.stdinFile && child.stdin) {
      streams.push(pipeline(createReadStream(io.stdinFile), child.stdin));
    }
    child.on("error", reject);
    child.on("close", (code) => {
      Promise.all(streams).then(() => {
        if (code === 0) resolve();
        else
          reject(
            new Error(`${argv[0] ?? "command"} failed (exit ${String(code)}): ${stderr.trim()}`),
          );
      }, reject);
    });
  });
}

export async function createBackup(options: BackupOptions): Promise<BackupManifest> {
  const { name, user } = databaseName(options.databaseUrl);
  if (existsSync(options.outDir) && (await readdir(options.outDir)).length > 0) {
    throw new Error(`${options.outDir} is not empty`);
  }
  await mkdir(options.outDir, { recursive: true, mode: 0o700 });

  const client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  let serverVersion: string;
  let migrations: number;
  try {
    serverVersion = (await client.query<{ v: string }>("show server_version")).rows[0]?.v ?? "";
    const applied = await client
      .query<{ n: string }>("select count(*)::text as n from drizzle.__drizzle_migrations")
      .catch(() => null);
    migrations = Number(applied?.rows[0]?.n ?? 0);
  } finally {
    await client.end();
  }

  const dump = path.join(options.outDir, "database.dump");
  await dockerExec(
    options.container,
    [
      "pg_dump",
      "--username",
      user,
      "--format",
      "custom",
      "--no-owner",
      "--no-acl",
      "--dbname",
      name,
    ],
    { stdoutFile: dump },
  );
  // Counted after the dump; run backups while Atlas is idle (or stopped) for an exact match.
  const rowCounts = await tableRowCounts(options.databaseUrl);

  const excluded = [
    "tmp",
    "previews",
    ...(options.includeWorkspaces === false ? ["workspaces"] : []),
  ];
  if (options.storageRoot && existsSync(options.storageRoot)) {
    const entries = (await readdir(options.storageRoot)).filter((e) => !excluded.includes(e));
    await run(
      "tar",
      ["-czf", path.join(options.outDir, "storage.tar.gz"), "-C", options.storageRoot, ...entries],
      { maxBuffer: 16 * 1024 * 1024 },
    );
  }

  const files: BackupManifest["files"] = {};
  for (const file of await readdir(options.outDir)) {
    const full = path.join(options.outDir, file);
    files[file] = { bytes: (await stat(full)).size, sha256: await sha256(full) };
  }
  const manifest: BackupManifest = {
    format: "atlas-backup.v1",
    createdAt: new Date().toISOString(),
    database: { name, serverVersion, migrations },
    files,
    rowCounts,
    storage: { included: "storage.tar.gz" in files, excluded },
  };
  await writeFile(
    path.join(options.outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600 },
  );
  return manifest;
}

export async function restoreBackup(
  options: RestoreOptions,
): Promise<{ manifest: BackupManifest; rowCounts: Record<string, number> }> {
  const manifest = JSON.parse(
    await readFile(path.join(options.backupDir, "manifest.json"), "utf8"),
  ) as Partial<BackupManifest> as BackupManifest;
  if ((manifest.format as string | undefined) !== "atlas-backup.v1") {
    throw new Error("Unknown backup format");
  }
  for (const [file, expected] of Object.entries(manifest.files)) {
    const actual = await sha256(path.join(options.backupDir, file));
    if (actual !== expected.sha256) throw new Error(`${file} does not match its checksum`);
  }
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(options.targetDatabase)) {
    throw new Error("Invalid target database name");
  }
  const { user } = databaseName(options.databaseUrl);

  const admin = new pg.Client({ connectionString: options.databaseUrl });
  await admin.connect();
  try {
    const exists = await admin.query("select 1 from pg_database where datname = $1", [
      options.targetDatabase,
    ]);
    if (exists.rowCount) {
      const counts = await tableRowCounts(
        withDatabase(options.databaseUrl, options.targetDatabase),
      );
      const nonEmpty = Object.keys(counts).length > 0;
      if (nonEmpty && !options.replace) {
        throw new Error(
          `Database ${options.targetDatabase} already has tables; restore into a new database or pass --replace`,
        );
      }
      await admin.query(
        `drop database ${pg.escapeIdentifier(options.targetDatabase)} with (force)`,
      );
    }
    await admin.query(`create database ${pg.escapeIdentifier(options.targetDatabase)}`);
  } finally {
    await admin.end();
  }

  await dockerExec(
    options.container,
    [
      "pg_restore",
      "--username",
      user,
      "--no-owner",
      "--no-acl",
      "--exit-on-error",
      "--dbname",
      options.targetDatabase,
    ],
    { stdinFile: path.join(options.backupDir, "database.dump") },
  );
  const rowCounts = await tableRowCounts(withDatabase(options.databaseUrl, options.targetDatabase));
  const mismatched = Object.entries(manifest.rowCounts).filter(
    ([table, n]) => rowCounts[table] !== n,
  );
  if (mismatched.length > 0) {
    throw new Error(
      `Restored row counts differ from the backup: ${mismatched.map(([t]) => t).join(", ")}`,
    );
  }

  if (options.storageDir && manifest.storage.included) {
    if (existsSync(options.storageDir) && (await readdir(options.storageDir)).length > 0) {
      throw new Error(`${options.storageDir} is not empty`);
    }
    await mkdir(options.storageDir, { recursive: true, mode: 0o700 });
    await run("tar", [
      "-xzf",
      path.join(options.backupDir, "storage.tar.gz"),
      "-C",
      options.storageDir,
    ]);
  }
  return { manifest, rowCounts };
}
