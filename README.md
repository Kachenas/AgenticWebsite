# Project Atlas

A local-first, agentic website-development system: **Atlas Engine** (projects, workflows, agents,
tools, isolated workspaces, events, approvals) and **Atlas Office** (management dashboard and,
later, a 3D office that visualizes real agent state).

> **Current phase:** 1 — Local infrastructure and database. The API can create and retrieve
> projects in PostgreSQL; no agents yet.
> See [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) §7 for progress.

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
- **Docker Desktop** with Compose v2 (PostgreSQL and Redis)

## Setup

```bash
nvm use                 # optional, selects Node 24
corepack enable pnpm    # provisions the pinned pnpm version
pnpm install
cp .env.example .env    # local only; never commit .env

pnpm infra:up           # start PostgreSQL (127.0.0.1:5442) and Redis (127.0.0.1:6379)
pnpm db:migrate         # apply database migrations
pnpm dev:api            # API on http://127.0.0.1:3000 (watch mode)
```

Try it:

```bash
curl http://127.0.0.1:3000/ready
curl -X POST http://127.0.0.1:3000/projects \
  -H 'content-type: application/json' -d '{"name":"Boutique hotel"}'
curl http://127.0.0.1:3000/projects
```

## Commands

| Command                        | What it does                                                  |
| ------------------------------ | ------------------------------------------------------------- |
| `pnpm build`                   | Build all workspaces (Turborepo, dependency-ordered)          |
| `pnpm typecheck`               | Strict TypeScript check of every workspace                    |
| `pnpm lint`                    | Type-aware ESLint across workspaces                           |
| `pnpm test`                    | Vitest unit tests (no infrastructure needed)                  |
| `pnpm test:integration`        | Integration tests against PostgreSQL/Redis (`infra:up` first) |
| `pnpm format`                  | Format with Prettier                                          |
| `pnpm format:check`            | Verify formatting                                             |
| `pnpm check`                   | typecheck + lint + test + format check (pre-commit gate)      |
| `pnpm clean`                   | Remove build output                                           |
| `pnpm infra:up` / `infra:down` | Start/stop PostgreSQL and Redis (data kept in named volumes)  |
| `pnpm db:generate`             | Generate a SQL migration after editing the Drizzle schema     |
| `pnpm db:migrate`              | Apply pending migrations to `DATABASE_URL`                    |
| `pnpm dev:api`                 | Run the API with reload                                       |

Run a command in one workspace: `pnpm --filter @atlas/contracts test`.

## Repository layout

```text
apps/          # Vue 3 office app (Phase 7)
services/
  api/         # @atlas/api — Fastify HTTP API
packages/
  config/      # @atlas/config — shared tsconfig + ESLint flat config
  contracts/   # @atlas/contracts — shared Zod schemas and types
  database/    # @atlas/database — Drizzle schema, migrations (drizzle/), repositories
docs/
  adr/         # Architecture Decision Records
  security/    # Security notes
storage/       # Local runtime data (gitignored, created at runtime)
```

New packages are added only when they have a real consumer (ARCHITECTURE.md §3). Follow the
`@atlas/contracts` pattern described in [ADR-002](./docs/adr/ADR-002-monorepo-tooling-and-conventions.md).

## API (Phase 1)

| Method | Path                   | Description                                     |
| ------ | ---------------------- | ----------------------------------------------- |
| GET    | `/health`              | Liveness; does not check dependencies           |
| GET    | `/ready`               | Readiness of PostgreSQL and Redis (503 if down) |
| POST   | `/projects`            | Create a project `{ name, description? }` → 201 |
| GET    | `/projects?limit=50`   | List projects, newest first (limit 1–100)       |
| GET    | `/projects/:projectId` | Get one project (404 if unknown)                |

Errors share one shape: `{ "error": { "code", "message", "requestId", "issues?" } }`. Send
`x-correlation-id` to correlate a request with its audit records.

## Local ports

| Service    | Port | Notes                                 |
| ---------- | ---- | ------------------------------------- |
| Vue office | 5173 | Phase 7                               |
| API        | 3000 | Phase 1–2                             |
| PostgreSQL | 5442 | Phase 1, bound to 127.0.0.1 (ADR-003) |
| Redis      | 6379 | Phase 1, bound to 127.0.0.1           |

## Security

Never commit secrets or `storage/`. See [PROJECT.md §9](./PROJECT.md) and
[docs/security/](./docs/security/).
