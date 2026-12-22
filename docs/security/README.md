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

## Workspace isolation and agent tools (Phase 5, ADR-009)

Coding agents are untrusted workloads. Controls are enforced by the runtime and verified by
integration tests against a real Docker daemon (`packages/workspace/tests`,
`services/orchestrator/tests/developer.integration.test.ts`).

- **Container baseline.** Non-root (`10001`), `--network none`, `--cap-drop ALL`,
  `no-new-privileges`, read-only root filesystem, size-limited `/tmp`, CPU/memory/pids/nofile
  limits. The only mount is the workspace directory; never the Docker socket, home, SSH, cloud,
  or Atlas credentials. No host environment variables are passed in. Tests assert each of these.
- **Host never touches workspace files.** Git and file operations run inside the container, so
  hostile hooks/config cannot execute on the host. File access resolves `realpath` in the
  container: symlinks cannot escape the task root; `.git` is never readable or writable.
- **Commands are argv arrays, never shell strings**, with an in-container kill timeout, bounded
  output, and a soft disk quota. The command policy (`workspace-commands.v1`) refuses shells,
  remote/push/config git operations, `npx`/`exec`, and `.git` mutation; dependency installation
  and merges return `requires_approval` and are audited. The policy is not the sandbox: allowed
  programs can spawn others, so containment relies on the container.
- **Authorization outside the prompt.** Every tool call checks the agent's allowlist,
  `canModifySource`, that the run is `working` on this task, that the task is `in_progress` and
  assigned to the agent, that the workspace is `ready` and belongs to the project, and the
  tool-call limit. Every call (allowed or denied) is recorded in `tool_calls` with a bounded,
  redacted summary; unrecordable calls fail closed.
- **Provider credentials stay out of the sandbox.** The Claude Agent SDK runs on the host with all
  built-in tools disabled, no filesystem settings/hooks/CLAUDE.md, a strict MCP config containing
  only Atlas tools, `dontAsk` permissions, and an environment limited to credential and proxy
  variables (no database/Redis URLs). The container never receives provider keys.
- **Paid runtimes are opt-in.** `CODING_RUNTIME` defaults to `fake` (no model calls).
- **Supply chain.** The SDK is pinned to a version that satisfies pnpm's minimum release age; no
  release-age exclusions are configured.

Known limitations: Docker is not a complete boundary against hostile code (use VM-backed sandboxes
before running untrusted third-party repositories at scale); the disk quota is soft; dependency
installation needs an approval flow and egress proxy that do not exist yet.

## Independent QA browser (Phase 6, ADR-010)

- **No network, still.** The QA browser container joins only the workspace container's network
  namespace: it reaches the preview on `127.0.0.1` and nothing else. The runner additionally
  aborts any request to another origin. Tests assert both.
- **QA cannot touch source.** The browser container mounts only a fresh artifacts directory —
  never the workspace. It runs as non-root `pwuser` with all capabilities dropped,
  `no-new-privileges`, a read-only root filesystem, and resource limits.
- **No agent-written code runs in the browser runner.** Test plans are a closed, validated step
  language (no scripts, same-origin paths only). Results are recorded by the runner; the agent
  cannot report a test as passed.
- **Preview server** serves only from the realpath of the chosen root (never `.git`), GET/HEAD
  only, on loopback.
- **Evidence handling.** Only expected artifact file names (regular files, size-capped) are
  ingested; artifacts are served with `x-content-type-options: nosniff`, and traces download as
  attachments.
- **Bounded automation.** The fix loop stops at QA-run and fix-attempt limits and the project
  budget, and escalates to a human with an audit record.

## Authentication and the office (Phase 7, ADR-011, ADR-012)

- **Everything is authenticated** except `/health`, `/ready`, and `/auth/session`: a session
  cookie (HttpOnly, SameSite=Strict, HMAC-signed, expiring) or the owner bearer token. Socket.IO
  handshakes use the same credentials. `ATLAS_ACCESS_TOKEN` (32+ characters) is required.
- **CSRF:** cookie-authenticated writes must carry an allowed `Origin` (`OFFICE_ORIGIN`); sign-in
  from foreign origins is refused; SameSite=Strict is a second layer.
- **Brute force:** five failed sign-ins per client per minute, then `429`. Token comparison is
  timing-safe; failed attempts are logged without the submitted value.
- **Authorization on the server:** approval decisions require the `owner` role; audit records name
  the authenticated user.
- **No XSS sinks:** the office never renders data as HTML (`vue/no-v-html` is a lint error);
  responses are Zod-validated; artifacts stay `nosniff` and traces download as attachments.
- **The token never reaches browser storage:** the office exchanges it once for an HttpOnly
  cookie. Rotating the token invalidates every session.

## Reliability and security hardening (Phase 11, ADR-016)

See the [hardening report](./hardening-report.md) for findings, evidence, and residual risks, and
[backup-restore.md](./backup-restore.md) for the tested backup procedure.

- **Tighter command policy.** Paths hidden in `--flag=value` arguments are checked; output options
  of read-only tools, git helper programs, `git apply --directory`, and taking over another
  task's branch are refused. Git hooks never run in workspaces (`core.hooksPath=/dev/null`).
- **Secrets stop at the boundary.** Files changed by a developer run are scanned (the task is
  blocked on a finding), and deliveries are refused when the source contains a credential.
  Findings never include the value. `pnpm security:secrets` scans this repository.
- **Safe cleanup.** Deleting workspace files is owner-only, needs the workspace id typed as
  confirmation, and is audited before and after; leftover containers of destroyed workspaces are
  removed at startup.
- **Every route is tested.** A test enumerates the API's route table and requires 401 without or
  with forged credentials and 403 for cross-origin cookie writes.
- **Audit attribution.** Starting and cancelling agent runs are audited with the user.
- **Scans:** `pnpm security:scan` (secrets and `pnpm audit --audit-level high`).

## Remote execution and cloud readiness (Phase 12, ADR-017)

- **Jobs grant nothing.** Queued jobs carry only ids; workers execute what persisted state allows,
  through the same authorization as local runs. A worker re-reads its own status before every
  job: one the owner disabled defers work instead of running it.
- **Signed workspace protocol.** The remote workspace provider signs every request (HMAC-SHA256
  over method, path, timestamp, nonce, body hash). Unsigned, stale, tampered, and replayed
  requests are refused (tested). It authenticates but does not encrypt: keep the workspace host
  on a private network restricted to the API, or behind TLS.
- **Secrets stay out of images and URLs.** `.dockerignore` excludes `.env`, storage, and backups;
  secrets can be mounted as files (`*_FILE`); managed database and cache passwords are kept
  apart from the URLs; in AWS they come from Secrets Manager, and the model key is never in
  Terraform state.
- **Workspace hosts are dedicated.** The worker controls Docker through the host socket (root
  equivalent), so hosts run nothing else. Workspace containers keep the ADR-009 isolation; in AWS
  the host's only egress is a domain allowlist (Network Firewall) and VPC endpoints, and IMDSv2
  with hop limit 1 keeps containers from instance credentials.
- **No automatic cloud changes.** Terraform is applied by an operator from a reviewed plan; CI
  runs only on pull requests; deploys are manual per environment and assume a short-lived OIDC
  role limited to images, task definitions, services, the office bucket, and its CDN.

## Planned documents

| Document                       | Phase                                                        |
| ------------------------------ | ------------------------------------------------------------ |
| Threat model (engine + agents) | 1–2                                                          |
| Secrets & credential handling  | 2                                                            |
| Workspace isolation validation | 5 (above; automated tests)                                   |
| Network egress policy          | 5 (none) → proxy with approvals later                        |
| Prompt-injection test cases    | 4, 11 (evaluation suites; repository-content injection test) |
| Backup/restore procedure       | 11 ([backup-restore.md](./backup-restore.md))                |

## Reporting

This is a local, single-user project. Record suspected security issues as tasks with severity and
reproduction evidence; never paste live credentials into issues, prompts, or documents.
