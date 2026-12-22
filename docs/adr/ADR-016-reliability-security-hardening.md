# ADR-016: Reliability and security hardening

- **Status:** Accepted
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approved 2026-12-22)

## Context

Phase 11 must show that Atlas handles failure and enforces its permissions
(IMPLEMENTATION_PLAN.md Phase 11). Most failure handling was built and tested in earlier phases
(checkpoint recovery, restart recovery, cancellation, duplicate decisions, the isolation
baseline, route authentication). A review against the Phase 11 task list found gaps:

- command-policy bypasses that write outside a task's worktree by hiding a path in a flag or
  using output options of read-only tools, and git options that run helper programs;
- git hooks in the shared repository would run when Atlas itself runs git;
- a race when several requests provision the same new workspace;
- agent-written credentials could leave the workspace in a delivery;
- no safe way to delete workspace files, and no handling of containers left behind;
- no tested backup and restore;
- run starts and cancellations not attributed in the audit log;
- no automated dependency or secret scanning, and no check that every route is protected.

The details and evidence are in [docs/security/hardening-report.md](../security/hardening-report.md).

## Decision

1. **Tighter command policy (`workspace-commands.v1`, same id).** Path checks also apply to
   `--flag=value` arguments. Output-writing options of read-only tools are refused (`sort -o`,
   a second `uniq` operand, `find -fls`, `git … --output`). `git apply --directory` and
   `--unsafe-paths`, helper-running git options (`grep -O`, `--open-files-in-pager`,
   `--ext-diff`, `--textconv`), and `--ignore-other-worktrees` are refused. The policy id is
   unchanged because the change only narrows what is allowed.
2. **Git hooks never run in workspaces.** The image's system git config sets
   `core.hooksPath=/dev/null` (workspace image version 2; existing containers are recreated
   automatically because the image tag changes).
3. **Workspace provisioning is serialised** per workspace with a transaction-scoped PostgreSQL
   advisory lock, so concurrent requests in one or several processes start one container.
4. **Secret scanning at the boundaries** (`@atlas/workspace` `scanForSecrets`). The rules are
   high-confidence only: provider and cloud keys, tokens, private keys, credentialed connection
   strings, and long literals assigned to key, token, or secret names. `git grep` runs inside the
   container as a prefilter; the rules are applied on the host. Findings record path, line, and
   rule, never the value.
   - After a developer run, the files it changed are scanned. Findings go into the
     implementation report, and the task is **blocked** instead of moving to review.
   - Before packaging, the delivered tree is scanned. Findings **fail the delivery**
     (`secrets_detected`) with no package.
   - `pnpm security:secrets` applies the same rules to this repository's tracked files. Test
     fixtures assemble fake credentials at runtime so the scan needs no exceptions.
5. **Safe, auditable cleanup.**
   - `POST /workspaces/:id/purge` deletes a workspace's files. It is owner-only, needs the
     workspace id repeated in the body, and requires a destroyed (or failed) workspace with no
     building delivery. It is audited as `workspace.purge_requested`, then `workspace.purged` or
     `workspace.purge_failed`. The row, its history, and `files_purged_at` remain.
   - Deletion runs in a throwaway container (no network, same non-root user, only that directory
     mounted), so files owned by the container user can be removed. The host only removes the
     emptied directory after checking it is a plain directory inside `WORKSPACE_ROOT`.
   - At startup, containers of workspaces recorded as destroyed or failed are removed and
     audited (`workspace.orphan_removed`). Containers with no record are only reported: they may
     belong to another Atlas database on the same machine.
6. **Backup and restore** (`pnpm db:backup`, `pnpm db:restore`).
   - A backup is a directory: a `pg_dump` custom-format dump, a `storage.tar.gz`, and a manifest
     with checksums and per-table row counts.
   - `pg_dump` and `pg_restore` run inside the PostgreSQL container, so their version matches
     the server and no password is passed on a command line.
   - Restores verify checksums, refuse a non-empty target unless `--replace` is given, and
     compare row counts after restoring. See
     [docs/security/backup-restore.md](../security/backup-restore.md).
7. **Audit attribution.** Starting developer and QA runs (`agent_run.started`) and requesting a
   cancellation (`agent_run.cancel_requested`) are audited with the requesting user.
8. **Continuous checks.**
   - `services/api/src/authorization.test.ts` enumerates every registered route (the API
     records its route table). It requires 401 without credentials or with forged ones, and 403
     for cookie writes from other origins. Dependencies are stubs that fail if touched, so new
     routes are covered automatically.
   - `pnpm security:scan` runs the secret scan and `pnpm audit --audit-level high`.

## Alternatives considered

- **Parsing every tool's options exhaustively.** Not feasible for GNU and BusyBox tools, and
  still not a sandbox. The policy narrows known write and exec paths; the container stays the
  boundary.
- **Blocking deliveries on any `password=` text.** Too many false positives (examples,
  documentation, validation code). High-confidence rules plus human review were chosen.
- **Purging files on the host directly.** Files created in the container may be owned by its
  user on Linux. A container-side delete avoids widening host permissions.
- **Host `pg_dump`.** Version skew (a host `pg_dump` 18 produces archives a 17 server cannot
  always restore) and password handling; using the server container's tools avoids both.
- **Adding dependency overrides for the moderate advisories.** They are in development tooling
  only, and overrides would pin versions outside pnpm's release-age policy.

## Consequences

- **Migration 0009:** `workspaces.files_purged_at`.
- **New API:** `POST /workspaces/:id/purge` (owner-only).
- **New commands:** `pnpm db:backup`, `pnpm db:restore`, `pnpm security:secrets`,
  `pnpm security:audit`, `pnpm security:scan`. `backups/` is gitignored.
- **Workspace image version 2** (hooks disabled); existing workspaces get a new container with
  their files on next use.
- Developer tasks with suspected secrets need a human to remove them before review.
- **Follow-ups:**
  - a VM-backed workspace provider for untrusted repositories at scale;
  - continuous database archiving;
  - duplicate-delivery tests for BullMQ when workers exist (Phase 12);
  - multi-user roles and per-user audit identity.
