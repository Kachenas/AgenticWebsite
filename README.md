# Project Atlas

A local-first, agentic website-development system: **Atlas Engine** (projects, workflows, agents,
tools, isolated workspaces, events, approvals) and **Atlas Office** (management dashboard and a
3D office that visualizes real agent state).

> **Current phase:** 12 — Optional AWS readiness (implemented; ADR-017 proposed; not deployed).
> Phases 0–11 are complete: planning with the Project Manager, tasks and specialist agents,
> isolated developer workspaces, independent QA with a bounded fix loop, the realtime office
> dashboard, the 3D office, observability with budgets and agent evaluations, and website
> templates with reproducible scaffolds and delivery packages, plus reliability and security
> hardening with tested backups. The Project Manager,
> Developer, and QA agents execute; the other roles are registered.

## Source-of-truth documents

Read these before making structural changes:

| Document                                           | Purpose                                      |
| -------------------------------------------------- | -------------------------------------------- |
| [PROJECT.md](./PROJECT.md)                         | Charter, approved stack, standards, security |
| [ARCHITECTURE.md](./ARCHITECTURE.md)               | System design, data model, events, isolation |
| [AGENTS.md](./AGENTS.md)                           | Agent roles, contracts, permissions          |
| [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) | Phased plan and acceptance criteria          |
| [docs/adr/](./docs/adr/)                           | Architecture Decision Records                |
| [docs/security/](./docs/security/)                 | Security notes and planned documents         |

## Prerequisites

- **Node.js ≥ 22.12** (Node 24 recommended; see `.nvmrc`)
- **pnpm 11** via Corepack (version pinned in `package.json` → `packageManager`)
- **Docker Desktop** with Compose v2 (PostgreSQL and Redis, and isolated agent workspaces)

## Setup

```bash
nvm use                 # optional, selects Node 24
corepack enable pnpm    # provisions the pinned pnpm version
pnpm install
cp .env.example .env    # local only; never commit .env

pnpm infra:up           # start PostgreSQL (127.0.0.1:5442) and Redis (127.0.0.1:6379)
pnpm db:migrate         # apply database migrations
pnpm dev:api            # API on http://127.0.0.1:3000 (watch mode)
pnpm dev:office         # Office on http://127.0.0.1:5173 (proxies /api and /socket.io)
```

### Signing in (ADR-011)

The API requires `ATLAS_ACCESS_TOKEN` (32+ characters) in `.env`; generate one with
`openssl rand -base64 36`. Open the office and sign in with it: it is exchanged for an HttpOnly
session cookie and never stored in the browser. Scripts can send it as
`Authorization: Bearer <token>`. Every endpoint except `/health`, `/ready`, and `/auth/session`
requires authentication.

### Model provider

The Project Manager calls Claude (`claude-opus-5-5`, high effort by default; see `.env.example`).
Sign in once with the Anthropic CLI (`ant auth login`), which needs no key, or set
`ANTHROPIC_API_KEY` in `.env`. To work offline at no cost, set `AI_PROVIDER=fake`: runs then
return clearly labelled `[sample]` outputs.

Each project has a model-spend budget (`DEFAULT_PROJECT_BUDGET_USD`, default $20); a typical plan
costs roughly $0.15–0.40 on Opus 5.5.

### Developer agent and workspaces (Phase 5)

The Full-stack Developer implements a `ready` task in an isolated Docker workspace: no network,
non-root, read-only root filesystem, resource limits, and only the workspace directory mounted
(ADR-009). The workspace image is built automatically from `packages/workspace/docker/` on first
use. Each task gets its own branch (`atlas/task-<key>`); Atlas commits it when the run ends and
moves the task to `in_review`.

`CODING_RUNTIME=fake` (the default) drives the real workspace tools from a scripted sample and
calls no model. Set `CODING_RUNTIME=claude-agent-sdk` to run the Claude Agent SDK (paid,
autonomous; credentials from `ANTHROPIC_API_KEY` or a Claude login stay on the host). Workspace
limits are configured with the `WORKSPACE_*` variables in `.env.example`.

### QA and the defect loop (Phase 6)

`POST /tasks/:taskId/qa` verifies a task in review: Atlas previews its branch inside the
workspace, the QA agent writes a declarative test plan, and an isolated Playwright container
(sharing only the workspace's loopback; no network, no source mount) executes it. Each
acceptance criterion is pass/fail/not run from real browser results; failures become defects
with steps, screenshots, and traces, routed to the developer as defect tasks. With
`{"autoFix": true}` Atlas loops fix → re-verify until QA passes or a limit escalates (ADR-010).

Try it:

```bash
curl http://127.0.0.1:3000/ready
curl -X POST http://127.0.0.1:3000/projects \
  -H 'content-type: application/json' -d '{"name":"Boutique hotel"}'
curl http://127.0.0.1:3000/projects
```

### The 3D office (Phase 8)

Open **Office** in the dashboard. Each agent sits at its role's desk (executive office, design
studio, engineering, QA lab, DevOps), and its animation follows its persisted runs only. Click an
avatar or its label for the agent's current task and run. Use **Floor plan** for a non-3D view;
the office switches to it automatically when WebGL or the 3D assets are unavailable. The
**Performance** checkbox (or `/office?perf`) shows frame rate, draw calls, and asset load times.

The models in `apps/office/src/office3d/assets/` are generated from code; after changing the
layout or the avatar, run `pnpm --filter @atlas/office assets:build` and commit the GLBs (a test
fails when they are stale). See ADR-013.

### Monitoring, budgets, and evaluations (Phase 9)

Open **Monitoring** in the office for component heartbeats (stale ones mean a process stopped
beating), work in progress, stuck runs, agent and tool statistics, spend against budgets, recent
traces, and evaluation results. Every request returns an `x-trace-id`; a task's **Trace** link
shows the waterfall from the API request through workflow steps, agent runs, and model calls to
each tool call. Traces are stored in PostgreSQL for `SPAN_RETENTION_DAYS`; set
`OTEL_EXPORTER_OTLP_ENDPOINT` to also export them (and metrics) to a collector. LangSmith is off
unless `LANGSMITH_TRACING=true` with a key. Prompts and outputs are never recorded in spans.

Each project has a model-spend budget (the default, or its own: **Change budget** on the
project's overview, owner only, audited). At 80% the office warns; at 100% new agent work is
refused with `budget_exceeded` until the budget is raised.

`pnpm eval` runs the agent evaluation suites offline (replayed reference replies through the
agents' real validation and repair code) and stores the results; repeated runs produce the same
fingerprint. See ADR-014.

### Website templates and deliveries (Phase 10)

Templates live in `templates/` (see **Templates** in the office or `pnpm templates list`):

| Template        | Status       | What it is                                                                |
| --------------- | ------------ | ------------------------------------------------------------------------- |
| `vue-marketing` | approved     | One-page Vue 3 marketing site driven by `src/content/site.json`; static   |
| `vue-node`      | approved     | The same site plus a dependency-free Node.js server with a contact API    |
| `vue-laravel`   | experimental | Vue frontend and a Laravel 12 API; not selectable (needs PHP and network) |

The sites need no packages: Vue is vendored and the build, preview server, and tests are plain
Node.js scripts, so they build inside workspaces, which have no network. The Project Manager
chooses a template with the plan (you approve it with the plan); the project is scaffolded on
`main` before the first developer task, or with **Scaffold and check** on the project overview.
`.atlas/template.lock.json` separates base template files from project files.

**Package main** (project overview) or **Package delivery** (a task in review or completed)
builds a `.tar.gz` with the source, requirements and plan, the implementation and QA reports,
baseline check results, preview instructions, and known limitations. Set `LOCAL_PREVIEW_PORT`
to also open the built site at `http://p-<token>.localhost:<port>/`.

After editing a template, run `pnpm templates verify` (and `-- --write` to re-pin its content
hash; bump its version if behaviour changed). `pnpm templates scaffold <id> <dir>` writes a
scaffold locally. See ADR-015.

### Hardening, backups, and scans (Phase 11)

Failure handling and permission enforcement are tested against adversarial cases; see
[docs/security/hardening-report.md](./docs/security/hardening-report.md).

- **Backups:** `pnpm db:backup` writes the database, `storage/`, and a checksummed manifest to
  `backups/` (gitignored); `pnpm db:restore -- <dir> --target <database>` restores into a new
  database and verifies every table's row count. See
  [docs/security/backup-restore.md](./docs/security/backup-restore.md).
- **Secrets:** a developer run that commits a credential is blocked for review, and deliveries
  containing one are refused. `pnpm security:secrets` scans this repository;
  `pnpm security:scan` also runs `pnpm audit --audit-level high`.
- **Cleanup:** after destroying a workspace's container, `POST /workspaces/:id/purge` with
  `{ "confirm": "<workspace id>" }` deletes its files (owner only, audited). Containers left
  behind by destroyed workspaces are removed at startup.

### Workers, remote workspaces, and AWS readiness (Phase 12)

By default everything runs in the API process. With `EXECUTION_MODE=queue`, the API queues
developer, QA, and delivery work and workers execute it:

```sh
EXECUTION_MODE=queue pnpm dev:api        # in one terminal
pnpm --filter @atlas/worker dev          # in another (or on another machine with Docker)
```

Workers register themselves (`GET /workers`); the owner can disable one
(`PUT /workers/:id/status`), and it stops taking jobs. A worker can also serve its workspaces to
an API that cannot run Docker (`WORKSPACE_HOST_PORT`, with `WORKSPACE_PROVIDER=remote` on the
API; requests are signed with `WORKSPACE_HOST_SECRET`). Artifacts can live in S3
(`STORAGE_DRIVER=s3`).

Container images, a full local container stack, and Terraform for AWS are in
[infrastructure/](./infrastructure/README.md). Nothing is deployed automatically: an operator
reviews and applies the Terraform plan, and releases run from the manual **deploy** workflow.
See ADR-017.

## Commands

| Command                         | What it does                                                         |
| ------------------------------- | -------------------------------------------------------------------- |
| `pnpm build`                    | Build all workspaces (Turborepo, dependency-ordered)                 |
| `pnpm typecheck`                | Strict TypeScript check of every workspace                           |
| `pnpm lint`                     | Type-aware ESLint across workspaces                                  |
| `pnpm test`                     | Vitest unit tests (no infrastructure needed)                         |
| `pnpm test:integration`         | Integration tests against PostgreSQL/Redis (`infra:up` first)        |
| `pnpm test:e2e`                 | Office in a real browser against the API (builds the office; Docker) |
| `pnpm eval`                     | Run agent evaluation suites offline and store the results            |
| `pnpm templates`                | Website templates: `list`, `verify [--write]`, `scaffold <id> <dir>` |
| `pnpm db:backup` / `db:restore` | Back up or restore the database and storage (verified)               |
| `pnpm security:scan`            | Repository secret scan and dependency audit (high and above)         |
| `pnpm format`                   | Format with Prettier                                                 |
| `pnpm format:check`             | Verify formatting                                                    |
| `pnpm check`                    | typecheck + lint + test + format check (pre-commit gate)             |
| `pnpm clean`                    | Remove build output                                                  |
| `pnpm infra:up` / `infra:down`  | Start/stop PostgreSQL and Redis (data kept in named volumes)         |
| `pnpm db:generate`              | Generate a SQL migration after editing the Drizzle schema            |
| `pnpm db:migrate`               | Apply pending migrations to `DATABASE_URL`                           |
| `pnpm dev:api`                  | Run the API with reload                                              |

Run a command in one workspace: `pnpm --filter @atlas/contracts test`.

## Repository layout

```text
apps/
  office/      # @atlas/office — Vue 3 dashboard and Three.js 3D office (projects, tasks, approvals, agents)
services/
  api/           # @atlas/api — Fastify HTTP API and in-process planning runs
  worker/        # @atlas/worker — executes queued developer, QA, and delivery jobs (ADR-017)
  agent-runtime/ # @atlas/agent-runtime — model and coding-runtime adapters (Anthropic, Agent SDK, fake)
  orchestrator/  # @atlas/orchestrator — LangGraph planning, tasks, workspaces, developer runs
packages/
  agents/      # @atlas/agents — agent definitions, versioned prompts, output validation
  config/      # @atlas/config — shared tsconfig + ESLint flat config
  contracts/   # @atlas/contracts — shared Zod schemas and types
  database/    # @atlas/database — Drizzle schema, migrations (drizzle/), repositories
  evaluations/ # @atlas/evaluations — agent evaluation datasets, graders, runner (`pnpm eval`)
  observability/ # @atlas/observability — logs, tracing, metrics, heartbeats (ADR-014)
  queue/       # @atlas/queue — BullMQ execution queues (ADR-017)
  storage/     # @atlas/storage — document storage adapter (local filesystem)
  templates/   # @atlas/templates — template catalog, scaffolds, template locks, packaging (ADR-015)
  tools/       # @atlas/tools — validated agent tools, server-side authorization, audit
  workspace/   # @atlas/workspace — workspace provider, Docker broker, command policy (ADR-009)
infrastructure/ # Container images, local container stack, Terraform for AWS (ADR-017)
templates/     # Website templates (vue-marketing, vue-node, vue-laravel) and shared layers (_layers/)
docs/
  adr/         # Architecture Decision Records
  security/    # Security notes
storage/       # Local runtime data (gitignored, created at runtime)
```

New packages are added only when they have a real consumer (ARCHITECTURE.md §3). Follow the
`@atlas/contracts` pattern described in [ADR-002](./docs/adr/ADR-002-monorepo-tooling-and-conventions.md).

## API

| Method | Path                                           | Description                                                                      |
| ------ | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| POST   | `/auth/session`                                | Sign in `{ token }` → session cookie · `GET` current session · `DELETE` sign out |
| GET    | `/health`                                      | Liveness; does not check dependencies                                            |
| GET    | `/ready`                                       | Readiness of PostgreSQL and Redis (503 if down)                                  |
| POST   | `/projects`                                    | Create a project `{ name, description? }` → 201                                  |
| GET    | `/projects?limit=50`                           | List projects, newest first (limit 1–100)                                        |
| GET    | `/projects/:projectId`                         | Get one project (404 if unknown)                                                 |
| POST   | `/projects/:projectId/workflows`               | Start a planning workflow `{ brief }` → 202                                      |
| GET    | `/projects/:projectId/workflows`               | Workflow history, newest first                                                   |
| GET    | `/workflows/:workflowId`                       | Status, phase, `pendingAction`, summary ids, outcome                             |
| GET    | `/workflows/:workflowId/events`                | Timeline (started, phase changes, waiting, decisions, …)                         |
| POST   | `/workflows/:workflowId/clarifications`        | Answer questions `{ answers: [{ questionId, answer }] }` → 202                   |
| POST   | `/workflows/:workflowId/retry`                 | Retry after a failed agent step → 202                                            |
| POST   | `/workflows/:workflowId/pause`                 | Pause at the next step boundary                                                  |
| POST   | `/workflows/:workflowId/resume`                | Resume a paused workflow → 202                                                   |
| POST   | `/workflows/:workflowId/cancel`                | Cancel (closes any pending approval)                                             |
| GET    | `/projects/:projectId/approvals?status=`       | Approval inbox                                                                   |
| GET    | `/approvals/:approvalId`                       | One approval                                                                     |
| POST   | `/approvals/:approvalId/decision`              | `{ decision: approve \| reject \| request_revision, comment? }` → 202            |
| GET    | `/projects/:projectId/tasks?status=`           | Tasks with owner, dependencies, criteria, evidence                               |
| GET    | `/tasks/:taskId`                               | One task                                                                         |
| GET    | `/tasks/:taskId/events`                        | Task history (created, assigned, status changes, dependency edits)               |
| POST   | `/tasks/:taskId/transition`                    | `{ to, reason?, evidence? }`; completing needs a passing result per criterion    |
| PUT    | `/tasks/:taskId/assignment`                    | `{ agentKey }` reassign the owner                                                |
| POST   | `/tasks/:taskId/dependencies`                  | `{ dependsOnTaskId }`; cycles are rejected (400)                                 |
| DELETE | `/tasks/:taskId/dependencies/:dependsOnTaskId` | Remove a dependency                                                              |
| GET    | `/tasks/:taskId/handoff`                       | The structured handoff the owner would receive                                   |
| GET    | `/agents` · `/agents/:agentKey`                | Agent registry (definitions, tools, limits; no prompts)                          |
| GET    | `/projects/:projectId/agent-runs`              | Agent run history (status, usage, errors)                                        |
| GET    | `/agent-runs/:runId`                           | One agent run                                                                    |
| GET    | `/projects/:projectId/documents?type=`         | Document metadata (brief, questions, answers, requirements, plan)                |
| GET    | `/documents/:documentId`                       | Document metadata and JSON content                                               |
| POST   | `/projects/:projectId/workspaces`              | Create (or return) the project workspace and start its container → 201           |
| GET    | `/projects/:projectId/workspaces`              | Workspace history                                                                |
| GET    | `/workspaces/:workspaceId`                     | Workspace with live container state and disk usage                               |
| POST   | `/workspaces/:workspaceId/destroy`             | Remove the container (files are kept); 409 while a run uses it                   |
| POST   | `/workspaces/:workspaceId/purge`               | Delete a destroyed workspace's files `{ confirm: workspaceId }` (owner, audited) |
| POST   | `/tasks/:taskId/execute`                       | Run the Full-stack Developer on a `ready` task → 202 `{ agentRunId }`            |
| POST   | `/agent-runs/:runId/cancel`                    | Cancel a developer run; uncommitted work stays on the task branch                |
| GET    | `/agent-runs/:runId/tool-calls`                | Every tool call of a run (allowed or denied), with redacted summaries            |
| POST   | `/tasks/:taskId/qa`                            | Verify a task in review `{ autoFix?, replan?, preview? }` → 202                  |
| GET    | `/tasks/:taskId/defects` · `/defects/:id`      | Defects with reproduction steps, expected/actual, and evidence                   |
| GET    | `/projects/:projectId/defects?status=`         | All defects of a project                                                         |
| GET    | `/tasks/:taskId/qa-loops` · `/qa-loops/:id`    | Feedback-loop state, counts, and escalation reason                               |
| POST   | `/qa-loops/:qaLoopId/cancel`                   | Stop an automatic QA → fix → re-verify loop                                      |
| GET    | `/tasks/:taskId/artifacts` · `/artifacts/:id`  | QA evidence metadata (screenshots, traces)                                       |
| GET    | `/artifacts/:artifactId/content`               | Evidence bytes (PNG inline; traces as downloads)                                 |
| GET    | `/approvals?status=`                           | Approval inbox across projects                                                   |
| GET    | `/agents/:agentKey/runs`                       | An agent's recent runs (its live status)                                         |
| GET    | `/projects/:projectId/events`                  | Project timeline (workflow, task, and agent events), newest first                |
| GET    | `/projects/:projectId/artifacts`               | All QA evidence of a project                                                     |
| GET    | `/templates` · `/templates/:templateId`        | Template catalog with availability and why a template cannot be selected         |
| GET    | `/projects/:projectId/template`                | Template from the approved plan, its rationale, and the scaffold                 |
| POST   | `/projects/:projectId/scaffold`                | Scaffold the approved template `{ runChecks? }` → 201 (idempotent)               |
| POST   | `/projects/:projectId/deliveries`              | Build a delivery package `{ taskId? }` (main when omitted) → 202                 |
| GET    | `/projects/:projectId/deliveries`              | Delivery history                                                                 |
| GET    | `/deliveries/:deliveryId`                      | Status, report, package artifact, preview URL                                    |
| GET    | `/workers`                                     | Registered workers (status, freshness, capabilities) and queued jobs per kind    |
| PUT    | `/workers/:workerId/status`                    | `{ status: active \| disabled }` (owner, audited)                                |
| WS     | `/socket.io`                                   | Realtime notifications (`atlas:event`, `atlas:resync`); same authentication      |

**Flow:** a workflow is `running` while an agent works and `waiting` when it needs you;
`pendingAction.type` says what for: `clarification` (answer the questions document), `approval`
(decide on the plan), or `retry` (an agent step failed: provider error, invalid output,
timeout, or budget). Approving makes the project `active`; requesting a revision sends your
comment back to the Project Manager; rejecting ends the workflow. Duplicate or out-of-date
commands return `409`.

Errors share one shape: `{ "error": { "code", "message", "requestId", "issues?" } }`. Send
`x-correlation-id` to correlate a request with its audit records.

## Local ports

| Service    | Port | Notes                                 |
| ---------- | ---- | ------------------------------------- |
| Vue office | 5173 | Phase 7–8, `pnpm dev:office`          |
| Previews   | —    | Phase 10, `LOCAL_PREVIEW_PORT` (off)  |
| API        | 3000 | Phase 1–2                             |
| PostgreSQL | 5442 | Phase 1, bound to 127.0.0.1 (ADR-003) |
| Redis      | 6379 | Phase 1, bound to 127.0.0.1           |

## Security

Never commit secrets or `storage/`. See [PROJECT.md §9](./PROJECT.md) and
[docs/security/](./docs/security/).
