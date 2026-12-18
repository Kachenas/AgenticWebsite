# ADR-001: Approved baseline technology stack

- **Status:** Accepted
- **Date:** 2026-12-18
- **Deciders:** Project owner (approved blueprint, PROJECT.md v1.0)

## Context

PROJECT.md §2 lists the approved architectural decisions and requires that they change only through
an ADR. This record makes that baseline the reference point for later ADRs.

## Decision

Adopt the stack approved in PROJECT.md §2 without modification:

| Area                   | Choice                                                                  |
| ---------------------- | ----------------------------------------------------------------------- |
| Language               | TypeScript (strict, ESM)                                                |
| Frontend / 3D          | Vue 3 + TypeScript + Vite; Three.js                                     |
| Backend API / realtime | Node.js + Fastify; Socket.IO                                            |
| Orchestration          | LangGraph.js (owns workflow decisions and durable workflow state)       |
| Background jobs        | BullMQ + Redis (job dispatch only; not the source of truth)             |
| Database / ORM         | PostgreSQL; Drizzle ORM and migrations                                  |
| Validation             | Zod at every trust boundary                                             |
| Coding execution       | Adapter-based runtime; Claude Agent SDK first                           |
| Browser QA             | Playwright                                                              |
| Logging / tracing      | Pino; OpenTelemetry; LangSmith optional                                 |
| Monorepo               | pnpm workspaces + Turborepo                                             |
| Local infrastructure   | Docker Compose for PostgreSQL and Redis; app services run as local Node |

Decision boundaries in PROJECT.md §2.1 apply (local-first ≠ unrestricted host access; the office UI
only reflects persisted backend state; providers stay behind interfaces).

## Alternatives considered

None in this record. It documents an approved baseline rather than an evaluation.

## Consequences

- Any deviation (e.g. a different queue, ORM, or frontend framework) requires a new ADR.
- Tooling details not covered by PROJECT.md (test runner, TS/ESLint conventions) are proposed
  separately in ADR-002.
