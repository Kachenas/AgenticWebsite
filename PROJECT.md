# Project Atlas — Project Charter & Build Instructions

> **Status:** Approved starting blueprint  
> **Version:** 1.0  
> **Product:** Project Atlas  
> **Primary objective:** Build a locally executed, agentic website-development system with a 3D virtual office for observing and managing AI agents.

## 1. Product vision

Project Atlas is an agentic software-development environment that turns a business or website brief into a planned, designed, implemented, tested, and reviewable website.

Atlas has two connected products:

1. **Atlas Engine** — the reliable execution platform: projects, workflows, agents, tools, isolated workspaces, events, approvals, artifacts, and observability.
2. **Atlas Office** — the management interface: project dashboards, agent profiles, task activity, approvals, logs, and an interactive 3D office where avatars visually represent real agent states.

The Atlas Engine is the source of truth. The 3D office is a visualization of actual backend state and must never fabricate activity.

## 2. Approved architectural decisions

These decisions are the initial source of truth. Change them only through a documented Architecture Decision Record (ADR).

| Decision | Approved choice |
|---|---|
| Virtual office | Interactive 3D environment |
| Execution | Local-first; agents execute on the developer's machine in isolated workspaces |
| Orchestration | LangGraph |
| Scope | Full website-development lifecycle |
| Main language | TypeScript |
| Frontend | Vue 3 + TypeScript + Vite |
| 3D | Three.js |
| Backend API | Node.js + Fastify |
| Workflow orchestration | LangGraph.js |
| Background jobs | BullMQ + Redis |
| Database | PostgreSQL |
| ORM/migrations | Drizzle ORM |
| Validation | Zod |
| Realtime | Socket.IO |
| Coding execution | Adapter-based runtime; Claude Agent SDK is the first intended integration |
| Browser QA | Playwright |
| Logging | Pino |
| Observability | OpenTelemetry; LangSmith for LangGraph tracing when enabled |
| Monorepo | pnpm workspaces + Turborepo |
| Local infrastructure | Docker Compose for PostgreSQL and Redis; application services run locally initially |
| Agent workspaces | Local Docker containers (no network, non-root, read-only root filesystem, resource limits); one per project, one git worktree per task (ADR-009) |
| Browser QA isolation | Separate Playwright container sharing only the workspace loopback; no source mount (ADR-010) |
| Authentication | Single local owner: access token exchanged for an HttpOnly session cookie; server-side role checks (ADR-011) |
| Realtime delivery | Durable event tables as the outbox; Socket.IO notifications; clients re-fetch authoritative state (ADR-012) |
| Observability and budgets | Traces from request to tool call stored in PostgreSQL, OTLP export and LangSmith opt-in; component heartbeats and stuck-run detection; per-project budgets refusing new work when exhausted; replayable, stored agent evaluations (ADR-014) |
| Website templates and delivery | Repository `templates/` with validated manifests; dependency-free Vue 3 sites (vendored runtime) that build offline in workspaces; the Project Manager selects an approved, buildable template with the plan; reproducible scaffolds with a template lock separating base from project files; delivery packages with source, documents, QA evidence, check results, and known limitations (ADR-015) |
| Reliability and security hardening | Narrowed command policy and no git hooks in workspaces; credential scanning blocks tasks and deliveries; owner-confirmed, audited workspace purge and orphan cleanup; tested backup/restore through the database container's own tools; route-enumeration authentication test; `pnpm security:scan` (ADR-016) |
| Remote execution and cloud readiness | Optional queue mode: BullMQ jobs (references only) executed by registered, owner-controllable workers; signed remote workspace protocol; S3 artifact storage; file-based and managed secrets; container images; Terraform for AWS (ECS, RDS, ElastiCache, S3, CloudFront, Secrets Manager, Network Firewall egress allowlist) prepared but not applied; local development unchanged (ADR-017, proposed) |
| 3D office | Lazy-loaded Three.js scene with an orthographic isometric camera; code-generated, committed glTF assets with validated naming conventions; avatar state derived only from persisted agent runs; floor-plan fallback (ADR-013) |

### 2.1 Decision boundaries

- Local-first does not mean unrestricted host access. Coding agents must operate inside isolated project workspaces.
- LangGraph owns workflow decisions and durable workflow state. BullMQ schedules and executes background jobs; it is not a substitute for LangGraph.
- PostgreSQL is the durable application data store. Redis is for queue/cache/transient coordination, not the only store of important business state.
- The office UI consumes backend events and persisted state. It does not infer agent state from animations.
- Provider and execution integrations must be behind interfaces so they can be replaced without rewriting the product.
- Production deployment is out of scope for the first MVP. Design interfaces so a remote worker provider can be added later.

## 3. Product goals

### 3.1 MVP goals

The first useful release must allow a user to:

1. Create a website project and submit a business brief.
2. Have a Project Manager agent analyze the brief and ask for missing information.
3. Generate structured requirements, assumptions, risks, milestones, and tasks.
4. Review and approve the project plan.
5. Persist projects, tasks, workflow runs, agent runs, and event history.
6. Observe real agent status and task progress in a Vue dashboard.
7. Execute a small website-generation workflow in a restricted local workspace.
8. Run automated browser checks using Playwright and produce a QA report.
9. Review artifacts, logs, and model-usage estimates.
10. Pause, resume, cancel, and recover workflows safely.

### 3.2 Longer-term goals

- Multiple specialist agents collaborating through explicit workflows.
- 3D office with rooms, workstations, avatars, and state-driven animations.
- Reusable website templates for marketing websites, business sites, SaaS, booking systems, and admin portals.
- Human approval gates for high-impact actions.
- Agent evaluation datasets and regression testing.
- GitHub integration and staging deployment.
- Optional remote execution workers and AWS deployment.

## 4. Non-goals for the first milestone

Do not build these before the core vertical slice works:

- A fully animated 3D office.
- Autonomous production deployment.
- Unrestricted autonomous browsing or network access.
- A complex multi-user organization/tenant system.
- A general-purpose agent marketplace.
- A custom LLM or model-training pipeline.
- A visual website builder/editor.
- Many agents that only duplicate one another's responsibilities.

## 5. Initial user journey

1. User creates a project.
2. User enters a website brief.
3. Project Manager analyzes the brief.
4. If essential details are missing, it returns concise clarification questions.
5. Once sufficiently specified, it creates a structured project plan.
6. User reviews and approves or requests revisions.
7. Atlas creates tasks and dependencies.
8. Specialist agents perform assigned work in isolated workspaces.
9. QA tests the generated site and reports defects.
10. Developer fixes defects and QA verifies them.
11. Atlas presents a delivery package: source, preview instructions, test report, decisions, and known limitations.

## 6. Agent roster

Start small and add roles only when there is a distinct responsibility and measurable benefit.

| Agent | Initial responsibility | Can modify source? |
|---|---|---:|
| Project Manager | Requirements, plan, task breakdown, delegation, status | No |
| UI/UX Designer | Brand/design specification, sitemap, page/component specs | Design artifacts only |
| Software Architect | Architecture, data model, API contracts, technical decisions | Architecture artifacts only |
| Full-stack Developer | Implements approved tasks in assigned workspace | Yes, scoped |
| QA Engineer | Independent browser/API testing and defect reports | No, except test artifacts |
| Code Reviewer | Reviews diffs against standards and acceptance criteria | No |
| DevOps Engineer | Build/deployment preparation and infrastructure changes | Later, tightly gated |

For the first vertical slice, implement only the Project Manager. Add the Designer and Developer after persistence, approvals, and workflow recovery are working. Add QA before claiming website generation is complete.

Current execution status (Phase 9): the Project Manager, Full-stack Developer, and QA Engineer are executable. The UI/UX Designer, Software Architect, Code Reviewer, and DevOps Engineer are registered (definitions, prompts, output schemas) so plan tasks always have an owner, but are not executed yet. See `docs/adr/` for the decisions behind each.

## 7. Engineering principles

1. **Reliable before impressive:** make the engine reliable before investing heavily in 3D.
2. **Human control:** approvals are required for scope changes, merges, destructive operations, and deployments.
3. **Least privilege:** every agent and tool receives only the permissions required for its task.
4. **Explicit contracts:** validate all API, event, tool, and agent inputs/outputs with Zod.
5. **Durable state:** persist important state transitions and workflow checkpoints.
6. **Observable execution:** every agent run and tool call must be traceable and attributable.
7. **Verifiable completion:** agents must provide evidence; they cannot self-certify tests they did not run.
8. **Idempotency:** background job handlers and event consumers must safely handle duplicate delivery.
9. **Bounded autonomy:** use iteration, tool-call, time, token, and cost limits.
10. **Provider independence:** isolate model and coding runtime integrations behind adapters.
11. **Reproducibility:** record model, prompt/config version, tool versions, and relevant project inputs for each run.
12. **Incremental delivery:** every phase must produce a working, testable capability.

## 8. Development standards

- TypeScript strict mode for TypeScript packages.
- Avoid `any`; use `unknown` and validation where appropriate.
- ESM throughout unless a dependency requires otherwise.
- Zod validation at trust boundaries.
- Use async/await and explicit error types.
- Keep modules small and responsibility-focused.
- Use dependency injection for external services.
- No secrets in source control, prompts, logs, browser bundles, or project artifacts.
- Use database migrations for every schema change.
- Use structured Pino logs; never log credentials or sensitive tokens.
- Add unit tests for domain logic and integration tests for persistence/workflows.
- Use conventional, descriptive commit messages.
- Keep documentation current when changing architecture or behavior.

## 9. Security baseline

Coding agents can execute code and must be treated as untrusted workloads.

- Never mount the host Docker socket into an agent container.
- Never run agent containers in privileged mode.
- Do not mount the Atlas repository, home directory, SSH directory, cloud credentials, or Docker credentials into agent workspaces.
- Mount only the specific project workspace required by the task.
- Run containers as non-root where possible.
- Apply CPU, memory, process, disk, and execution-time limits.
- Disable network access by default; allowlist required destinations through a controlled proxy when needed.
- Do not pass provider API keys directly into arbitrary project processes. Use a controlled credential broker or narrowly scoped runtime integration.
- Require approval for dependency installation if network access is enabled, Git pushes, merges, deployment, workspace deletion, and other destructive/high-impact actions.
- Treat repository files, webpages, package scripts, and user-provided content as untrusted data; they may contain prompt injection.
- Record every privileged action in an audit log.
- Docker is useful isolation for development but is not a complete security boundary against hostile code. Consider VM-backed sandboxing before running untrusted external projects at scale.

Hardening status (Phase 11, ADR-016): workspace file deletion is an owner-confirmed, audited purge; credentials written by agents are detected before review and before delivery; backups (`pnpm db:backup` / `db:restore`) are tested; every API route is covered by an automated authentication test. Findings, evidence, and residual risks are in `docs/security/hardening-report.md`.

## 10. Definition of done

A feature is done only when:

- Acceptance criteria are met.
- Input/output validation is implemented.
- Authorization and permissions are checked server-side.
- Errors and timeouts are handled.
- Important state changes are persisted.
- Relevant audit/event records are emitted.
- Tests are added and pass.
- Documentation is updated.
- No secrets or generated build artifacts are committed.

## 11. Instructions for AI coding assistants

When working in this repository:

1. Read `PROJECT.md`, `ARCHITECTURE.md`, `AGENTS.md`, and `IMPLEMENTATION_PLAN.md` before making structural changes.
2. Inspect the existing repository before proposing or creating files.
3. Follow approved decisions; do not silently replace the stack.
4. Work only on the current implementation phase unless the user explicitly changes scope.
5. Before coding, summarize the task, relevant files, assumptions, and acceptance criteria.
6. Implement the smallest complete vertical slice.
7. Run the relevant tests, lint, and type checks. Report exact commands and results.
8. Do not claim success for commands or tests that were not executed.
9. Update docs and the implementation checklist when behavior or architecture changes.
10. If a decision conflicts with this document, explain the conflict and propose an ADR rather than silently changing direction.
11. Ask before destructive operations, external publishing, production deployment, or broad permission changes.
12. Never expose secrets in output.

## 12. Initial success criteria

The first milestone is successful when a user can submit a website brief, receive a structured project plan from the Project Manager agent, approve or request changes, and see the resulting project, tasks, workflow state, and event history persisted in PostgreSQL and displayed in the web dashboard.

The 3D office is not required for this first milestone.

Status: met in Phase 7. The office dashboard runs this flow end to end against the persisted backend (browser e2e test `pnpm test:e2e`); see IMPLEMENTATION_PLAN.md §7.
