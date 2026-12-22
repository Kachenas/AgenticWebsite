# Architecture Decision Records

Material architecture changes are recorded here as `ADR-NNN-short-title.md` (ARCHITECTURE.md §16).
Copy [`ADR-000-template.md`](./ADR-000-template.md) to start a new record.

**Statuses:** `Proposed` → `Accepted` | `Rejected`; later `Superseded by ADR-NNN` or `Deprecated`.
An ADR that changes an approved decision in `PROJECT.md` §2 needs human approval before it becomes `Accepted`.

| ADR                                                     | Title                                                              | Status   |
| ------------------------------------------------------- | ------------------------------------------------------------------ | -------- |
| [001](./ADR-001-approved-baseline-stack.md)             | Approved baseline technology stack                                 | Accepted |
| [002](./ADR-002-monorepo-tooling-and-conventions.md)    | Monorepo tooling, build, lint, and test convention                 | Accepted |
| [003](./ADR-003-local-postgres-host-port.md)            | Local PostgreSQL host port 5442                                    | Accepted |
| [004](./ADR-004-phase-1-persistence-conventions.md)     | Phase 1 persistence and API conventions                            | Accepted |
| [005](./ADR-005-document-storage-adapter.md)            | Document storage adapter (local filesystem first)                  | Accepted |
| [006](./ADR-006-phase-2-agent-execution.md)             | Phase 2 agent execution: provider adapter and in-process runs      | Accepted |
| [007](./ADR-007-langgraph-planning-workflow.md)         | LangGraph planning workflow, embedded orchestrator, human approval | Accepted |
| [008](./ADR-008-tasks-delegation-agent-registry.md)     | Tasks, dependencies, delegation, and the agent registry            | Accepted |
| [009](./ADR-009-workspace-broker-and-coding-runtime.md) | Workspace broker, local Docker isolation, and the coding runtime   | Accepted |
| [010](./ADR-010-qa-browser-and-defect-loop.md)          | Independent QA browser, defects, and the bounded feedback loop     | Accepted |
| [011](./ADR-011-local-owner-authentication.md)          | Local owner authentication and server-side authorization           | Accepted |
| [012](./ADR-012-realtime-events-and-office.md)          | Realtime event delivery and the office application                 | Accepted |
| [013](./ADR-013-3d-office-and-asset-pipeline.md)        | The 3D office, its asset pipeline, and state-driven avatars        | Accepted |
| [014](./ADR-014-observability-budgets-evaluations.md)   | Observability, budgets, and agent evaluations                      | Accepted |
| [015](./ADR-015-website-factory-templates.md)           | Website factory, templates, and delivery packages                  | Accepted |
| [016](./ADR-016-reliability-security-hardening.md)      | Reliability and security hardening                                 | Accepted |
| [017](./ADR-017-remote-execution-aws-readiness.md)      | Remote execution and AWS readiness                                 | Proposed |

Decisions still to be recorded (from ARCHITECTURE.md §16 and the Phase 0 review):

- Moving the orchestrator to its own process behind BullMQ (with the worker service; ADR-007 §1).
