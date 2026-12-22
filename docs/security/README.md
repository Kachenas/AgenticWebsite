# Security

The authoritative security baseline is [PROJECT.md §9](../../PROJECT.md) and
[ARCHITECTURE.md §11](../../ARCHITECTURE.md). This folder holds supporting security documents as
they are produced (threat models, workspace-isolation validation, review records).

## Repository hygiene (Phase 0)

- **Secrets never enter source control.** Only `.env.example` (blank values) is tracked; `.env`,
  `.env.*`, key/certificate files, and `credentials.json` are gitignored.
- **Runtime data is never tracked.** `storage/` (workspaces, artifacts, logs) is gitignored.
- **No secrets in logs, prompts, browser bundles, or artifacts.** Environment variables will be
  validated at startup (Phase 1); secret-bearing variables must never be echoed in logs or errors.
- **Environment validation never echoes values.** Startup errors name the variable only, because
  values such as `DATABASE_URL` contain credentials.
- **Loopback by default.** PostgreSQL, Redis, and the API bind to `127.0.0.1`.
- **No internal details in responses.** 5xx bodies are generic; `/ready` reports only
  `timeout`/`unavailable`; Pino redacts `authorization`, `cookie`, `x-api-key`, and `set-cookie`.
- **Model credentials stay with the SDK.** Atlas never reads, forwards, stores, or logs
  `ANTHROPIC_API_KEY`; the SDK resolves it (or an `ant auth login` profile) itself.
- **Prompt-injection mitigation (Project Manager).** Briefs and answers are wrapped in delimiters
  that untrusted text cannot close, and the prompt tells the model to treat them as data. The
  output is schema-validated, then semantically validated. The agent has no tools in Phase 2, so
  injected text cannot trigger actions; at worst it degrades a plan that a human reviews.
- **Storage paths are validated.** Keys cannot be absolute or contain `..`, resolved paths must
  stay under `STORAGE_ROOT`, files are `0600`, and writes never overwrite (ADR-005).
- **Dependency install scripts are denied by default** (`allowBuilds` in `pnpm-workspace.yaml`).
- **Lint guards.** `no-console` is an error so application logging goes through Pino (redaction is
  configured in Phase 1/9); `no-explicit-any` forces validation of untrusted data with Zod.

## Planned documents

| Document                       | Phase |
| ------------------------------ | ----- |
| Threat model (engine + agents) | 1–2   |
| Secrets & credential handling  | 2     |
| Workspace isolation validation | 5     |
| Network egress policy          | 5     |
| Prompt-injection test cases    | 4, 11 |
| Backup/restore procedure       | 11    |

## Reporting

This is a local, single-user project. Record suspected security issues as tasks with severity and
reproduction evidence; never paste live credentials into issues, prompts, or documents.
