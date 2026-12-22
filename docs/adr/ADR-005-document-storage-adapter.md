# ADR-005: Document storage adapter (local filesystem first)

- **Status:** Accepted
- **Date:** 2026-12-18
- **Deciders:** Project owner (chose "local files + DB metadata"); technical lead

## Context

Phase 2 produces documents (briefs, clarification questions and answers, requirements, plans).
ARCHITECTURE.md §8.3 says large documents live in local storage with metadata in PostgreSQL,
behind an adapter that S3 can replace later. Plans are roughly 10–40 KB of JSON today; later
phases add screenshots, reports, and source bundles.

## Decision

1. **`@atlas/storage`** defines `ObjectStorage` (`put`, `get`, `delete`). The first implementation
   is `LocalFileStorage`; callers depend only on the interface.
2. **Layout:** `STORAGE_ROOT/projects/<projectId>/<document-type>/<documentId>.json`.
   `STORAGE_ROOT` defaults to `./storage`, resolved from the repository root, which is gitignored.
   It replaces the unused `ARTIFACT_ROOT` from `.env.example`.
3. **URIs** stored in `documents.storage_uri` are provider-qualified (`local://<key>`), so a
   future `s3://` provider can coexist during a migration.
4. **Safety:**
   - Keys are lowercase slash-separated segments; absolute paths, `.`/`..`, and other
     characters are rejected, and resolved paths must stay inside the root.
   - Writes go to a temp file and are hard-linked into place, so they are atomic and never
     overwrite.
   - Files are mode `0600` and directories `0700`. Objects are capped at 5 MiB.
5. **Metadata in PostgreSQL:** `documents` gains `content_type`, `size_bytes`, `sha256`, and
   `agent_run_id` (producer), with a unique `(project_id, type, version)`. Versions are
   allocated under a project row lock.
6. **Consistency:** files are written first, then the metadata row inside a transaction. If the
   transaction fails, the written files are deleted (best effort). A crash between the two can
   leave an orphan file, but never a row pointing at a missing file.

## Alternatives considered

- **JSON in a PostgreSQL column** — simpler and transactional, but deviates from the
  architecture and bloats the database once binary artifacts arrive.
- **Content-addressed storage (key = sha256)** — natural deduplication, but harder to inspect by
  hand. The checksum is stored instead.

## Consequences

- Backups must include both PostgreSQL and `STORAGE_ROOT` (Phase 11 backup procedure).
- An orphan-file sweep (files without a `documents` row) is a later maintenance job.
- Swapping to S3 means implementing `ObjectStorage` and migrating `local://` objects.
