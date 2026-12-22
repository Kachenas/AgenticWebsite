# Backup and restore

Atlas keeps its state in two places: PostgreSQL (projects, workflows, tasks, runs, audit logs,
deliveries) and `STORAGE_ROOT` (documents, artifacts, delivery packages, and workspace
repositories). A backup captures both. The procedure is tested by
`packages/database/tests/backup.integration.test.ts` (ADR-016).

## What a backup contains

`pnpm db:backup` writes `backups/atlas-<timestamp>/` (gitignored, owner-only files):

| File             | Content                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| `database.dump`  | `pg_dump` custom format, without owners or privileges                   |
| `storage.tar.gz` | `STORAGE_ROOT` without `tmp/` and `previews/` (workspaces included)     |
| `manifest.json`  | Server version, migrations applied, sha256 of each file, rows per table |

`pg_dump` runs inside the PostgreSQL container (`docker exec`), so it always matches the server
version and no password appears on a command line.

Backups contain project data and audit history. Keep them on encrypted storage you control; they
contain no Atlas credentials (`.env` is not backed up).

## Taking a backup

1. Prefer a quiet moment: stop the API (or make sure no runs or deliveries are active). Row
   counts in the manifest are taken right after the dump; activity in between makes the restore
   check report a difference.
2. `pnpm infra:up` (PostgreSQL must be running).
3. `pnpm db:backup` — or `pnpm db:backup -- --out /path/to/dir`, `--no-workspaces` to skip
   workspace repositories (much smaller; projects can no longer resume development), or
   `--no-storage` for the database only.

## Restoring

Restores never overwrite a database that has tables unless `--replace` is given.

1. Stop the API.
2. Restore into a new database and check it:

   ```sh
   pnpm db:restore -- backups/atlas-<timestamp> --target atlas_restored --storage-dir storage-restored
   ```

   The command verifies every file's checksum before starting, restores with
   `--exit-on-error`, and compares the row count of every table with the manifest.

3. Point Atlas at the restored data: set `DATABASE_URL` to the new database and `STORAGE_ROOT`
   (and `WORKSPACE_ROOT`) to the restored directory, or move the directories into place.
4. Run `pnpm db:migrate` (a no-op for a backup from the same version; applies newer migrations
   otherwise), then start the API. Startup reconciliation marks workspaces whose containers are
   missing as `stopped`; they are recreated with their files on next use.

To replace the current database in place (destructive), add `--replace`; the existing database is
dropped first. Take a fresh backup before doing this.

## Limitations

- Backups are point-in-time copies, not continuous archiving (no WAL shipping or PITR).
- Workspace containers are not backed up; they are disposable and recreated from the files.
- Restoring storage over a non-empty directory is refused; restore to a new directory and swap.
