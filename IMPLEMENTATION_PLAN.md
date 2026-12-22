# Project Atlas — Phased Implementation Plan

> **Status:** Ready to begin  
> **Version:** 1.0  
> **Approach:** Build a working vertical slice first, then expand into multi-agent execution and the 3D office.

## 1. Delivery strategy

Build in this order:

1. Local foundation and persistence.
2. One useful Project Manager agent.
3. Durable LangGraph workflow and approvals.
4. Multi-agent contracts and delegation.
5. Isolated coding workspace.
6. Automated QA.
7. Realtime management dashboard.
8. 3D office.
9. Monitoring, evaluation, and hardening.
10. Website factory templates and delivery workflow.
11. Reliability/security.
12. Optional AWS execution and deployment.

Do not start with the 3D environment. A beautiful office without a reliable engine is only a mockup.

## 2. Milestones and acceptance criteria

## Phase 0 — Repository and decisions

**Goal:** Establish the repository and project conventions.

Tasks:
- Create the monorepo.
- Add pnpm workspace configuration.
- Add Turborepo configuration.
- Add shared TypeScript configuration.
- Add ESLint/Prettier.
- Add `.gitignore` and `.env.example`.
- Add the four source-of-truth documents.
- Create `docs/adr/` and `docs/security/`.
- Create a basic README with setup instructions.

Acceptance criteria:
- `pnpm install` succeeds.
- Workspace packages are discovered.
- Lint/typecheck/build scripts are defined.
- No secrets or runtime storage are tracked.
- Architecture decisions are documented.

## Phase 1 — Local infrastructure and database

**Goal:** Run the basic platform locally with persistent storage.

Tasks:
- Create Docker Compose for PostgreSQL and Redis.
- Bind local database ports to loopback.
- Add health checks and named volumes.
- Create the database package.
- Configure Drizzle ORM and migrations.
- Create initial tables: projects, agents, tasks, workflow_runs, agent_runs, approvals, documents, artifacts, agent_events, audit_logs.
- Add repositories for core entities.
- Add environment validation.
- Add API health/readiness routes.

Acceptance criteria:
- PostgreSQL and Redis start reliably.
- Migrations can be applied to a clean database.
- A project can be created and retrieved through the API.
- Database health/readiness is reported correctly.
- Integration tests cover project persistence.

## Phase 2 — API and first Project Manager agent

**Goal:** Submit a brief and receive a structured project plan.

Tasks:
- Build Fastify API service.
- Define shared Zod contracts.
- Integrate the first model provider through an adapter.
- Create Project Manager agent definition and versioned prompt.
- Implement requirements-analysis input/output schemas.
- Implement clarification response format.
- Implement project-plan output schema.
- Persist agent runs and usage metadata when available.
- Add request/run correlation IDs.

Acceptance criteria:
- User can submit a project brief.
- Agent returns valid structured output.
- Missing essential information produces clarification questions.
- Requirements and plans are saved.
- Invalid model output is rejected/repaired within bounded limits.
- Provider errors are visible and do not lose the project.

## Phase 3 — LangGraph workflow and human approval

**Goal:** Make the project workflow durable and resumable.

Tasks:
- Implement project graph and typed state.
- Add intake, clarification, planning, and approval nodes.
- Configure PostgreSQL checkpointer.
- Persist workflow run/thread identifiers.
- Implement approve, reject, and revision-request actions.
- Implement pause/resume/cancel.
- Add workflow event records.
- Test process restart during an approval pause.

Acceptance criteria:
- Workflow can pause for user input/approval.
- Approval decision resumes the correct workflow.
- Rejection/revision routes to the correct node.
- Restarted service can recover a persisted workflow.
- Duplicate resume requests do not create duplicate work.

## Phase 4 — Task management and specialist agents

**Goal:** Convert approved plans into delegated, trackable work.

Tasks:
- Implement task and dependency schema/repositories.
- Validate dependency graphs and prevent cycles.
- Implement task assignment and status transitions.
- Create agent registry and shared agent contract.
- Add UI/UX Designer and Software Architect definitions.
- Implement structured handoffs using task/artifact references.
- Add basic Code Reviewer and QA definitions (execution can follow later).
- Add agent event and audit records.

Acceptance criteria:
- Approved project plan creates tasks and dependencies.
- Agents receive only relevant context.
- Each task has acceptance criteria and an owner.
- Task and agent-run history is visible through API.
- Invalid or cyclic dependencies are rejected.

## Phase 5 — Workspace broker and coding runtime

**Goal:** Allow a developer agent to implement a bounded task in a local isolated workspace.

Tasks:
- Define WorkspaceProvider interface.
- Implement LocalDockerWorkspaceProvider.
- Create a hardened development container image.
- Run as non-root.
- Do not mount Docker socket or host credentials.
- Apply CPU/memory/process/time limits.
- Restrict filesystem to assigned workspace.
- Add command execution policy and output limits.
- Add Git branch/worktree support.
- Integrate first coding runtime adapter (Claude Agent SDK if selected).
- Normalize runtime events and usage metadata.
- Add cancellation and cleanup.

Acceptance criteria:
- Workspace can be created, inspected, and destroyed.
- Developer agent can modify only its assigned project workspace.
- Agent can run approved commands and report exit codes.
- Agent cannot read Atlas secrets or unrelated host files.
- Tool calls and file changes are auditable.
- Interrupted runs leave a recoverable workspace state.

Security gate:
- Do not enable unrestricted network access.
- Do not expose provider credentials to arbitrary project commands.
- Validate container isolation before executing untrusted repositories.

## Phase 6 — QA and feedback loop

**Goal:** Verify generated websites independently and support bounded defect repair.

Tasks:
- Integrate Playwright.
- Define test plan and test result schemas.
- Add browser workspace/preview URL handling.
- Capture screenshots, traces, console errors, and network failures.
- Create structured defect tasks.
- Route defects to developer.
- Re-run relevant tests after fixes.
- Add retry/iteration limits and escalation.

Acceptance criteria:
- QA can test a running website.
- Each acceptance criterion is pass/fail/not-run.
- Defects contain reproduction steps and evidence.
- Developer receives defect references, not vague summaries.
- QA verifies fixes independently.
- Workflow stops after configured retry/budget limits.

## Phase 7 — Office dashboard and realtime events

**Goal:** Provide a usable management interface before 3D.

Tasks:
- Build Vue 3 + TypeScript office application.
- Add project list/detail.
- Add project creation and brief submission.
- Add requirements/plan review.
- Add task board.
- Add agent directory and detail panel.
- Add approval inbox.
- Add activity timeline and artifact list.
- Add Socket.IO subscriptions.
- Implement reconnect and state resynchronization.

Acceptance criteria:
- User can manage the first project flow in the UI.
- Agent and task statuses reflect persisted backend state.
- UI recovers after reconnect by fetching current state.
- Repeated/out-of-order events do not corrupt display state.
- Approval actions are authenticated/authorized server-side.

## Phase 8 — Three.js 3D office

**Goal:** Add the interactive virtual office as a visualization of real Atlas activity.

Tasks:
- Establish Three.js scene inside Vue.
- Implement orthographic/isometric camera.
- Create/import initial office GLB.
- Add room zones and workstations.
- Add one reusable avatar rig and animation set.
- Map canonical agent statuses to animation states.
- Add agent selection and profile panel.
- Add room navigation and task indicators.
- Add loading fallback and non-3D dashboard mode.
- Profile frame rate and asset loading.

Acceptance criteria:
- Office loads without blocking core dashboard functions.
- Agents are placed based on assigned role/room.
- Avatar state changes only in response to real backend state.
- Selecting an avatar shows current agent/task/run data.
- UI remains usable when 3D assets fail to load.
- Performance is measured on the target development machine.

## Phase 9 — Observability, budgets, and evaluations

**Goal:** Make Atlas measurable and debuggable.

Tasks:
- Add Pino structured logs.
- Add OpenTelemetry traces/metrics.
- Add trace context propagation.
- Add LangSmith tracing when configured.
- Track agent runs, tool calls, queue metrics, worker heartbeats.
- Track provider usage and pricing-versioned cost estimates.
- Add project/run budget limits.
- Add stuck-run detection.
- Build monitoring views.
- Create agent evaluation datasets and regression tests.

Acceptance criteria:
- A task can be traced across API, workflow, worker, agent, and tool calls.
- Agent run costs can be attributed to a project when provider data allows.
- Worker failures and stale heartbeats are visible.
- Budget exhaustion stops or pauses execution predictably.
- Agent evaluation results are repeatable and stored.

## Phase 10 — Website factory and templates

**Goal:** Produce repeatable websites rather than scaffolding every project from scratch.

Tasks:
- Create Vue marketing template.
- Create Vue + Laravel template.
- Create Vue + Node template.
- Define template metadata and compatibility.
- Add template selection to project planning.
- Add template scaffold tool.
- Add build/test commands to template manifests.
- Add artifact packaging and delivery report.
- Add preview instructions and optional local preview URL.

Acceptance criteria:
- Agent can select an approved template based on project requirements.
- Template scaffold is reproducible.
- Project-specific customization is isolated from the base template.
- Generated site builds and passes baseline checks.
- Delivery package contains source, docs, QA report, and known limitations.

## Phase 11 — Reliability and security hardening

**Goal:** Prove the platform handles failure and enforces its permissions.

Tasks:
- Test duplicate queue delivery.
- Test worker shutdown during execution.
- Test provider timeout and cancellation.
- Test workflow recovery from checkpoints.
- Test database backup/restore.
- Test path traversal and command-policy bypass attempts.
- Test prompt injection in repository content.
- Test network restrictions.
- Test secret redaction.
- Test resource quotas and cleanup.
- Add dependency/security scanning.
- Review authorization and audit trails.

Acceptance criteria:
- Duplicate jobs do not duplicate irreversible actions.
- Crashed workers do not leave runs indefinitely active.
- Workflows recover or fail explicitly.
- Agent permissions are enforced outside prompts.
- Secrets do not appear in logs or workspace files.
- Workspace cleanup is safe and auditable.
- Backup/restore procedure is documented and tested.

## Phase 12 — Optional AWS readiness

**Goal:** Move selected services and workers to cloud infrastructure without rewriting the core.

Tasks:
- Containerize API, orchestrator, and worker.
- Add remote WorkspaceProvider implementation.
- Prepare ECR images.
- Prepare ECS service/task definitions.
- Configure RDS PostgreSQL and ElastiCache if appropriate.
- Configure S3 artifact storage.
- Configure Secrets Manager.
- Design controlled egress for coding workers.
- Configure CI/CD and environment separation.
- Add remote worker registration and health reporting.
- Test local and remote workers against the same contracts.

Acceptance criteria:
- Office/API can be hosted independently from workers.
- Remote workers can register and process authorized jobs.
- Workspace isolation and egress policies are enforced.
- Artifacts persist in cloud storage.
- Local development remains supported.

## 3. First vertical slice: exact build order

The first vertical slice is the highest priority. Complete these tasks in order:

1. Initialize monorepo and scripts.
2. Start PostgreSQL and Redis with Docker Compose.
3. Create project table and migration.
4. Create Fastify health and project endpoints.
5. Create Vue page to submit a website brief.
6. Add model-provider adapter.
7. Implement Project Manager prompt and Zod output schema.
8. Generate structured requirements and plan.
9. Persist the agent run, requirements, plan, and tasks.
10. Display plan and tasks in Vue.
11. Add approve/request-revision controls.
12. Add LangGraph checkpointing and prove pause/resume.
13. Add activity timeline and event history.

### Vertical slice acceptance test

Given a brief such as:

> Build a responsive marketing website for a boutique hotel with room listings, an inquiry form, gallery, location information, and an admin-managed content area.

Atlas must:
- Create a project record.
- Identify missing information without inventing facts.
- Produce requirements, assumptions, exclusions, and acceptance criteria.
- Generate a task plan with dependencies.
- Save the outputs and agent-run history.
- Display the result in the office dashboard.
- Pause for user approval.
- Resume after approval or revise after feedback.
- Preserve state after an orchestrator restart.

## 4. Suggested initial local configuration

Example development ports:

| Service | Port |
|---|---:|
| Vue/Vite | 5173 |
| Fastify API | 3000 |
| PostgreSQL | 5442 (host) → 5432 (container); see ADR-003 |
| Redis | 6379 |
| OpenTelemetry OTLP gRPC | 4317 |
| OpenTelemetry OTLP HTTP | 4318 |

Example `.env.example`:

```dotenv
NODE_ENV=development
APP_PORT=3000
OFFICE_ORIGIN=http://localhost:5173

DATABASE_URL=postgresql://atlas:change-me@127.0.0.1:5442/atlas
REDIS_URL=redis://127.0.0.1:6379

AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=
OPENAI_API_KEY=

LANGSMITH_TRACING=false
LANGSMITH_API_KEY=
LANGSMITH_PROJECT=project-atlas-local

WORKSPACE_ROOT=./storage/workspaces
ARTIFACT_ROOT=./storage/artifacts

MAX_CONCURRENT_AGENTS=2
MAX_AGENT_ITERATIONS=20
MAX_TOOL_CALLS_PER_RUN=100
DEFAULT_TASK_TIMEOUT_SECONDS=1800
DEFAULT_PROJECT_BUDGET_USD=20
```

These values are local development defaults only. Validate environment variables at startup, use a local secrets mechanism, and never commit a populated `.env`.

## 5. Quality gates for every phase

Before moving to the next phase:

- [ ] Relevant unit tests pass.
- [ ] Relevant integration tests pass.
- [ ] TypeScript typecheck passes.
- [ ] Lint passes.
- [ ] No secrets are committed.
- [ ] Permissions are enforced server-side.
- [ ] Errors/timeouts have defined behavior.
- [ ] Important state transitions are persisted.
- [ ] Events and logs are useful and redacted.
- [ ] Documentation is updated.
- [ ] Acceptance criteria have evidence.

## 6. Working method with Claude Code or another coding assistant

For each implementation task:

1. Ask the assistant to read all four source-of-truth documents.
2. Ask it to inspect the current repository and report the current phase.
3. Give it one phase or a small task from this plan.
4. Require a short implementation plan before edits.
5. Require it to list files it expects to create/change.
6. Have it implement the smallest complete increment.
7. Require actual test/typecheck/lint output.
8. Review the diff and security implications.
9. Update checkboxes and documentation.
10. Commit only after review.

Suggested task prompt:

```text
Read PROJECT.md, ARCHITECTURE.md, AGENTS.md, and
IMPLEMENTATION_PLAN.md before doing any work.

Inspect the repository and identify the current implementation
phase. Work only on the following task:

[TASK]

Before editing:
1. Summarize the relevant architecture.
2. List the files you expect to create or modify.
3. State assumptions and risks.
4. Define acceptance criteria.

Implement the smallest complete solution consistent with the
source-of-truth documents.

After editing:
1. Run relevant tests, lint, and type checks.
2. Report the exact commands and actual results.
3. Summarize changed files.
4. Identify incomplete work and known limitations.
5. Update implementation checklists/docs if appropriate.

Do not silently change approved architecture decisions.
Do not perform destructive, external, or deployment actions
without explicit approval.
```

## 7. Progress tracking

Update this table as work is completed.

| Phase | Status | Exit evidence |
|---|---|---|
| 0. Repository and decisions | Complete | Workspace, scripts, docs; `pnpm check` passes; ADR-001–003 accepted |
| 1. Infrastructure/database | Complete | Migrations and persistence tests; `pnpm test:integration` passes |
| 2. Project Manager agent | Implemented — live model smoke test deferred until all phases are done | Valid plan from brief (fake provider); `pnpm test:integration` passes |
| 3. LangGraph workflow | Complete | Pause/resume/recovery tests; restart-during-approval and kill -9 recovery verified |
| 4. Specialist agents | Complete (ADR-008 accepted) | Tasks from approved plan, cycle rejection, evidence-gated completion, scoped handoffs |
| 5. Workspace/coding runtime | Complete (ADR-009 accepted) — live Agent SDK run deferred until all phases are done | Isolation baseline verified against real Docker; developer runs with fake runtime; `pnpm test:integration` passes |
| 6. QA feedback loop | Complete (ADR-010 accepted) — live QA planner run deferred until all phases are done | Isolated Playwright runs against workspace previews; defects with evidence; bounded loop with escalation; `pnpm test:integration` passes |
| 7. Office dashboard | Complete (ADR-011, ADR-012 accepted) | Vue office; token sessions; realtime via event-table outbox; browser e2e (`pnpm test:e2e`) covers the first project flow, live updates, and reconnect resync |
| 8. 3D office | Complete (ADR-013 accepted) | Lazy Three.js office with role-placed, state-driven avatars from persisted runs; floor-plan fallback; measured at 60 fps on the target MacBook (M4); browser e2e covers placement, selection, state changes, and asset failure |
| 9. Observability/evaluations | Complete (ADR-014 accepted) — live evaluation runs deferred until all phases are done | Traces from API request to tool call stored locally (OTLP export optional); heartbeats and stuck-run detection; per-project budgets with predictable refusal; stored, repeatable agent evaluations (`pnpm eval`); monitoring view |
| 10. Website factory | Complete (ADR-015 accepted) | Three templates with validated manifests (`vue-marketing` and `vue-node` approved and buildable offline; `vue-laravel` experimental, not selectable); template selected with the plan and recorded on approval; reproducible scaffolds (equal tree hashes) with a template lock; generated sites build and pass baseline checks in the workspace; QA runs on the template's own preview; delivery packages with source, documents, QA report, checks, and known limitations; optional local preview; `pnpm test:integration` and `pnpm test:e2e` pass |
| 11. Hardening | Complete (ADR-016 accepted) | Hardening report (`docs/security/hardening-report.md`): command-policy bypasses closed and git hooks disabled; repository prompt injection refused against an obeying model; no route to host, private ranges, or DNS; credential scanning blocks tasks and deliveries; owner-confirmed, audited purge and orphan cleanup; provisioning race fixed; QA shutdown recovery; tested backup/restore; route-enumeration authorization test; `pnpm security:scan` (no high/critical advisories); `pnpm test:integration` and `pnpm test:e2e` pass |
| 12. AWS readiness | Implemented (ADR-017 proposed) — not deployed; AWS apply awaits the owner | API and workers split through BullMQ (references only, claims on persisted state); registered, disable-able workers with cancellation and drain; remote workspace provider with signed requests, one contract tested against local and remote; S3 storage tested against an S3-compatible server; container images built; containerized API in queue mode with a separate worker verified end to end; Terraform for AWS validated (Network Firewall egress allowlist, private data stores, ECS on Fargate and EC2, CloudFront, OIDC deploys); CI on pull requests, manual deploys; `pnpm test:integration` and `pnpm test:e2e` pass |

## 8. Scope-change policy

When requirements change:
- Record the request.
- Identify impacted phases, schema, APIs, agents, and security controls.
- Estimate cost and complexity.
- Update the relevant source-of-truth document.
- Add an ADR for architectural changes.
- Obtain user approval before changing scope or protected behavior.

## 9. First task to execute

Start with **Phase 0 — Repository and decisions**.

Do not build agents, the 3D office, or cloud infrastructure in the first coding task. Establish a clean monorepo, tooling, documentation, environment conventions, and local infrastructure entry point first.

**Current position (2026-12-22):** Phases 0–11 are complete, and the first vertical slice (§3) and its acceptance test are met through the office dashboard; the 3D office visualizes real agent state (ADR-013), and every task is traceable, budgeted, and monitored, with stored agent evaluations (ADR-014). Plans select an approved template, projects are scaffolded reproducibly, and deliveries are packaged with their evidence and limitations. A buildable Laravel template and Vite-based templates wait for approved dependency installation. Failure handling and permission enforcement are tested against adversarial cases, with findings and evidence in `docs/security/hardening-report.md`. Phase 12 is implemented and awaits acceptance of ADR-017: Atlas can run as separately hosted API and workers, with cloud storage and infrastructure code for AWS, while local development is unchanged; nothing has been deployed to AWS. All phases are then complete. Deferred until all phases are done: live model runs (the Project Manager smoke test, Claude Agent SDK developer run, QA planner run, and live evaluation suites); all automated tests use offline providers.
