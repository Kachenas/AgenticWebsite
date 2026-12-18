# Architecture Decision Records

Material architecture changes are recorded here as `ADR-NNN-short-title.md` (ARCHITECTURE.md §16).
Copy [`ADR-000-template.md`](./ADR-000-template.md) to start a new record.

**Statuses:** `Proposed` → `Accepted` | `Rejected`; later `Superseded by ADR-NNN` or `Deprecated`.
An ADR that changes an approved decision in `PROJECT.md` §2 needs human approval before it becomes `Accepted`.

| ADR                                                  | Title                                              | Status   |
| ---------------------------------------------------- | -------------------------------------------------- | -------- |
| [001](./ADR-001-approved-baseline-stack.md)          | Approved baseline technology stack                 | Accepted |
| [002](./ADR-002-monorepo-tooling-and-conventions.md) | Monorepo tooling, build, lint, and test convention | Accepted |
| [003](./ADR-003-local-postgres-host-port.md)         | Local PostgreSQL host port 5442                    | Accepted |
| [004](./ADR-004-phase-1-persistence-conventions.md)  | Phase 1 persistence and API conventions            | Proposed |

Decisions still to be recorded (from ARCHITECTURE.md §16 and the Phase 0 review):

- Local Docker as the first workspace provider (Phase 5).
- First coding runtime: Claude Agent SDK adapter (Phase 5).
- Event delivery / transactional outbox implementation (Phase 1–3).
- Authentication approach for single-user local mode (Phase 1–2).
- Storage abstraction and local layout (needed before documents/artifacts are written, Phase 2).
- LangGraph checkpointer schema placement alongside Drizzle-managed tables (Phase 3).
- 3D asset pipeline (Phase 8).
