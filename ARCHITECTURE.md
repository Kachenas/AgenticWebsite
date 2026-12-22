# Project Atlas — Technical Architecture

> **Status:** Initial architecture baseline  
> **Version:** 1.0  
> **Architecture style:** Local-first modular monorepo, event-driven execution, graph-orchestrated agents

## 1. System overview

Project Atlas consists of two major layers:

- **Atlas Engine:** API, orchestration, agents, tools, workers, workspace isolation, persistence, event delivery, and observability.
- **Atlas Office:** Vue application that visualizes projects, tasks, agent activity, approvals, and eventually a 3D office.

The backend and database are authoritative. The frontend is a client of the Atlas Engine.

## 2. High-level architecture

```mermaid
flowchart TB
    USER[Human Supervisor]
    OFFICE[Vue 3 Office UI]
    API[Fastify API]
    WS[Socket.IO Gateway]
    PG[(PostgreSQL)]
    REDIS[(Redis)]
    GRAPH[LangGraph Orchestrator]
    QUEUE[BullMQ Queues]
    WORKER[Worker Service]
    RUNTIME[Agent Runtime]
    BROKER[Workspace Broker]
    SANDBOX[Isolated Local Workspace]
    PROVIDER[LLM / Coding Provider]
    QA[Playwright QA]
    OBS[OpenTelemetry / LangSmith]

    USER --> OFFICE
    OFFICE <--> API
    OFFICE <--> WS
    API --> PG
    API --> GRAPH
    GRAPH --> PG
    GRAPH --> QUEUE
    QUEUE <--> REDIS
    WORKER --> QUEUE
    WORKER --> RUNTIME
    RUNTIME <--> PROVIDER
    RUNTIME --> BROKER
    BROKER --> SANDBOX
    SANDBOX --> QA
    API --> OBS
    GRAPH --> OBS
    WORKER --> OBS
    RUNTIME --> OBS
    WS --> PG
```

## 3. Monorepo structure

```text
project-atlas/
├── apps/
│   └── office/                  # Vue 3 dashboard and Three.js office
├── services/
│   ├── api/                     # Fastify HTTP API and Socket.IO gateway
│   ├── orchestrator/            # LangGraph graph definitions and runtime
│   ├── worker/                  # BullMQ workers and job processors
│   └── agent-runtime/           # Provider-neutral agent execution adapters
├── packages/
│   ├── contracts/               # Shared Zod schemas and TypeScript types
│   ├── database/                # Drizzle schema, migrations, repositories
│   ├── agents/                  # Agent definitions, prompts, output schemas
│   ├── workflows/               # Reusable graph nodes and workflow contracts
│   ├── tools/                   # Validated tools and authorization policies
│   ├── events/                  # Event schemas, publisher, subscriptions
│   ├── workspace/               # Workspace provider interface and policies
│   ├── knowledge/               # Project docs and retrieval (later)
│   ├── observability/            # Logging, tracing, metrics
│   └── config/                  # Shared lint, TS, and runtime config
├── templates/
│   ├── vue-marketing/
│   ├── vue-laravel/
│   └── vue-node/
├── infrastructure/
│   ├── docker/
│   └── observability/
├── storage/                     # Local runtime data; gitignored
├── docs/
│   ├── adr/
│   ├── agent-specifications/
│   ├── workflows/
│   └── security/
├── tests/
│   ├── integration/
│   ├── e2e/
│   └── agent-evaluations/
├── PROJECT.md
├── ARCHITECTURE.md
├── AGENTS.md
├── IMPLEMENTATION_PLAN.md
├── package.json
├── pnpm-workspace.yaml
└── turbo.json
```

Keep package names and workspace boundaries consistent. Avoid creating empty abstractions without a current consumer.

**Current state (Phase 12).** Implemented: `apps/office`, `services/api`, `services/orchestrator`, `services/agent-runtime`, `services/worker` (ADR-017), `packages/{config, contracts, database, agents, storage, tools, workspace, observability, evaluations, templates, queue}` (`packages/evaluations` holds the agent evaluation datasets planned under `tests/agent-evaluations`; ADR-014), and `templates/{vue-marketing, vue-node, vue-laravel}` with shared layers in `templates/_layers/` (`packages/templates` loads and scaffolds them; ADR-015). `infrastructure/{docker, terraform}` (ADR-017). Not yet created (no consumer): `packages/{workflows, events, knowledge}`, `infrastructure/observability`, and the top-level `tests/` folders (tests live next to each package; the browser e2e test is in `services/api/tests`). Event schemas live in `packages/contracts`, the workspace provider and command policy in `packages/workspace` (ADR-009), and validated tools with authorization in `packages/tools`.

## 4. Runtime responsibilities

### 4.1 Office UI

Responsibilities:
- Project creation and project overview.
- Task board and workflow progress.
- Agent directory and agent detail panels.
- Approval inbox.
- Logs, artifacts, and cost/usage summaries.
- Realtime updates through Socket.IO.
- Three.js scene and avatar animation (later phase).

The office UI must not call model providers directly and must not make authorization decisions.

Implemented (ADR-012): Vue 3 + TypeScript + Vite in `apps/office`; it reaches the API through a same-origin proxy (`/api`, `/socket.io`), validates every response with the shared Zod contracts, and never renders data as HTML. The 3D office (`/office`, ADR-013) is a lazy route whose Three.js scene loads only when opened, with a floor-plan fallback.

### 4.2 API service

Responsibilities:
- Authentication/session boundary (single-user local mode may be used initially).
- Project, task, agent, approval, artifact, and run endpoints.
- Request validation using shared Zod contracts.
- Authorization checks.
- Workflow start/pause/resume/cancel commands.
- Event subscription and Socket.IO connection handling.
- Health/readiness endpoints.

Implemented authentication (ADR-011): a single local owner. `ATLAS_ACCESS_TOKEN` is exchanged for an HMAC-signed, HttpOnly, SameSite=Strict session cookie (or sent as a bearer token by scripts). Every route except `/health`, `/ready`, and `/auth/session` requires authentication; cookie-authenticated writes must come from an allowed office origin; approval decisions require the `owner` role.

### 4.3 Orchestrator

Responsibilities:
- Define and execute LangGraph workflows.
- Maintain graph state and checkpoints.
- Route tasks and agent handoffs.
- Pause at human approval boundaries.
- Recover interrupted workflows.
- Apply retry and escalation policies.

The graph should store identifiers and compact structured state, not large source files or full artifact contents. Store those externally and refer to them by ID/path.

Current state: the orchestrator runs embedded in the API process (ADR-007) until the worker service exists. The planning workflow is a LangGraph graph; developer runs (ADR-009) and the bounded QA → fix → re-verify loop (ADR-010) are in-process services whose state is fully persisted (`agent_runs`, `tasks`, `defects`, `qa_loops`) and reconciled after a restart. Moving them into LangGraph graphs and BullMQ workers is planned with the worker split. The website factory (ADR-015) is another in-process service: plan approval records the template the Project Manager chose, scaffolds are made before the first developer task, and delivery packages are built in the background (deliveries left building by a stopped process are failed at startup).

### 4.4 Worker

Responsibilities:
- Consume BullMQ jobs.
- Execute long-running operations.
- Provision and destroy workspaces.
- Run agent tasks and browser tests.
- Enforce timeout and retry policies.
- Emit structured events and results.

Workers must be idempotent. A duplicate job must not create duplicate irreversible side effects.

Current state (ADR-017): `services/worker` consumes BullMQ queues (one per job kind: `developer_run`, `qa_run`, `delivery_build`) when the API runs with `EXECUTION_MODE=queue`; with `inline` (the local default) the same services run in the API process. Jobs carry references only; workers claim work through persisted state (a queued run, a building delivery), so duplicate deliveries are no-ops. Workers register in `workers`, beat, can be disabled by the owner (checked before every job), poll cancellation requests, drain on shutdown, and never decide QA loop steps (the API does, from persisted state). A worker can serve its workspaces to the API through a signed workspace-host protocol (`RemoteWorkspaceProvider`). Planning workflows still run in the API process.

### 4.5 Agent runtime

Responsibilities:
- Provide a provider-neutral execution interface.
- Build the provider request from validated task input and agent definition.
- Enforce model, iteration, timeout, and tool-call limits.
- Mediate tool calls and permissions.
- Normalize provider events into Atlas events.
- Capture token usage and provider metadata when available.

Provider-specific behavior must remain inside adapters. Do not assume every provider supports identical cancellation, streaming, session resume, or tool semantics.

### 4.6 Workspace broker

Responsibilities:
- Create, inspect, execute in, and destroy workspaces.
- Enforce filesystem and command scope.
- Apply resource and network policies.
- Create Git branches/worktrees.
- Capture command output and exit codes.
- Manage workspace lifecycle and cleanup.

Initial provider: local Docker. Future providers may include VM-backed or cloud task execution.

Implemented (ADR-009, ADR-010): `LocalDockerWorkspaceProvider` drives the Docker CLI with argument arrays. Git and file operations run inside the container (never on the host); file access is realpath-checked. Commands are argv arrays under the `workspace-commands.v1` policy (no shell; dependency installation and merges return `requires_approval`). The broker also serves a preview of a task worktree on the container's loopback, which the isolated QA browser container reaches by sharing that network namespace.

Website factory (ADR-015): the approved template is scaffolded into the workspace repository as one commit on `main` (written inside the container, with `.atlas/template.lock.json` recording each file's blob id and role), before the first task branch is created. Baseline checks run the manifest's argv commands under the command policy in a throwaway detached worktree. Delivery packages take a `git archive` made inside the container (stored, never extracted on the host) and the built site read through the broker's file operations; the optional local preview serves that copy on loopback, one `*.localhost` origin per preview.

## 5. Agent execution model

An **agent definition** is a reusable role/configuration. An **agent run** is one execution of that definition for a task.

Agent execution lifecycle:

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> starting
    starting --> planning
    planning --> working
    working --> waiting
    waiting --> working
    working --> testing
    testing --> reviewing
    reviewing --> completed
    planning --> blocked
    working --> blocked
    testing --> failed
    reviewing --> failed
    blocked --> working
    queued --> cancelled
    working --> cancelled
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
```

Use a canonical state vocabulary in shared contracts. UI animation names are a separate mapping from backend statuses.

Suggested agent statuses:
- `idle`
- `queued`
- `starting`
- `thinking`
- `planning`
- `working`
- `testing`
- `reviewing`
- `waiting`
- `blocked`
- `completed`
- `failed`
- `cancelled`
- `offline`

Avoid using transient states as durable task states unless the transition is meaningful and recorded.

## 6. LangGraph workflow design

Use LangGraph.js for durable, stateful workflow orchestration.

Recommended graph layers:

1. **Project graph:** intake → clarification → requirements → planning → approval → execution → QA → review → delivery.
2. **Specialist subgraphs:** focused workflows for design, development, and QA.
3. **Tool execution:** individual authorized operations invoked by an agent.

### 6.1 Project workflow state

Keep state compact and typed. Example conceptual shape:

```ts
type ProjectWorkflowState = {
  projectId: string;
  workflowRunId: string;
  currentPhase:
    | "intake"
    | "clarification"
    | "planning"
    | "approval"
    | "design"
    | "development"
    | "testing"
    | "review"
    | "delivery"
    | "blocked"
    | "completed";
  requirementsDocumentId: string | null;
  planDocumentId: string | null;
  taskIds: string[];
  activeAgentRunIds: string[];
  pendingApprovalId: string | null;
  completedTaskIds: string[];
  failedTaskIds: string[];
  errors: Array<{ code: string; message: string; retryable: boolean }>;
};
```

### 6.2 Persistence

- Use a supported LangGraph PostgreSQL checkpointer.
- Persist application records in Atlas tables.
- Persist checkpoint data using the checkpointer's supported mechanism.
- Do not hand-roll a checkpoint format.
- Store `thread_id` and checkpoint references in Atlas workflow records.
- Test pause/resume and process restart recovery early.

### 6.3 Human-in-the-loop

Use explicit approval nodes/interrupts for:
- Requirements and scope approval.
- Design approval when required.
- Merge or branch promotion.
- External publishing/deployment.
- Destructive operations.
- Credential/network permission changes.

An approval must be a persisted record with requester, action, target, context, decision, reviewer, timestamps, and audit event.

## 7. Queue architecture

BullMQ and Redis handle background job dispatch. LangGraph remains the workflow brain.

Suggested queues:
- `agent-execution`
- `workspace-provisioning`
- `browser-qa`
- `artifact-processing`
- `maintenance`

Job payloads should contain IDs and small validated parameters, not secrets or large files.

Required queue controls:
- Bounded concurrency.
- Exponential backoff for retryable failures.
- Maximum attempts.
- Job timeouts.
- Dead-letter/failed-job inspection.
- Idempotency keys for side-effecting work.
- Graceful worker shutdown.

## 8. Database model

Use PostgreSQL and Drizzle. UUID primary keys are recommended. Use UTC timestamps (`timestamptz`) and explicit status enums or validated text values.

### 8.1 Core tables

| Table | Purpose / key fields |
|---|---|
| `users` | Local user identity; id, email, display_name, created_at |
| `projects` | id, owner_id, name, description, status, settings, created_at |
| `project_members` | project_id, user_id, role |
| `agents` | id, key, name, role, instructions_version, model_config, tool_policy, enabled |
| `tasks` | id, project_id, parent_task_id, assigned_agent_id, title, description, status, priority, acceptance_criteria, due_at |
| `task_dependencies` | task_id, depends_on_task_id |
| `agent_runs` | id, agent_id, task_id, project_id, provider, model, status, started_at, ended_at, error |
| `agent_events` | id, project_id, agent_run_id, agent_id, event_type, payload, occurred_at |
| `tool_calls` | id, agent_run_id, tool_name, input_summary, output_summary, status, duration_ms |
| `workflow_runs` | id, project_id, graph_name, thread_id, status, current_phase, started_at, ended_at |
| `approvals` | id, project_id, task_id, requested_by, action_type, target_ref, context, status, reviewed_by, reviewed_at |
| `documents` | id, project_id, type, title, storage_uri, version, created_by |
| `artifacts` | id, project_id, task_id, type, storage_uri, metadata, created_at |
| `workspaces` | id, project_id, provider, external_id, root_path, status, resource_limits, created_at |
| `model_usage` | id, agent_run_id, provider, model, input_tokens, output_tokens, cached_tokens, estimated_cost, pricing_version |
| `audit_logs` | id, project_id, actor_type, actor_id, action, target_type, target_id, metadata, created_at |

Implemented so far (migrations `0000`–`0010`): all tables above except `users` and `project_members` (single local owner, ADR-011). Additional tables: `workflow_events` and `task_events` (timelines, with a `sequence` per stream), `defects` and `qa_loops` (ADR-010), `trace_spans`, `component_heartbeats`, `evaluation_runs`, and `evaluation_results` (ADR-014), and `deliveries` (ADR-015). `projects.budget_usd` holds a per-project budget; `projects.template_*` the template from the approved plan and `workspaces.scaffold` the scaffold commit (ADR-015); `workspaces.files_purged_at` an owner-confirmed file deletion (ADR-016); `workers` registers execution workers and `agent_runs.cancel_requested_at` carries cancellations to them (ADR-017); `agent_runs` and `tool_calls` record their `trace_id`, and runs their owning `instance_id` and `last_activity_at`. `tasks` has `kind` (`work` | `defect`); `tool_calls` records every tool call, allowed or denied (ADR-009). Actors are recorded as `(type, id)` pairs.

### 8.2 Constraints and indexes

- Unique `agents.key`.
- Unique `(task_id, depends_on_task_id)` in dependencies.
- Prevent a task depending on itself; detect dependency cycles in domain logic.
- Index `tasks(project_id, status)`.
- Index `agent_runs(project_id, status, started_at)`.
- Index `agent_events(project_id, occurred_at)`.
- Index `approvals(project_id, status, created_at)`.
- Index `workflow_runs(project_id, status)`.
- Use foreign keys and deliberate delete behavior.
- Prefer soft deletion or explicit archival for projects; do not cascade-delete audit history.
- Consider partitioning/high-volume event tables only when measured volume justifies it.

### 8.3 Event and document storage

Store large documents, screenshots, source bundles, and logs in local storage initially. Keep metadata and storage references in PostgreSQL.

Suggested local storage:

```text
storage/
  projects/<project-id>/
    requirements/
    design/
    architecture/
    screenshots/
    reports/
    exports/
  workspaces/<workspace-id>/
  logs/
```

The `storage/` directory must be gitignored. Define a storage adapter so local files can later be replaced by S3.

### 8.4 Data ownership

- Projects/tasks/approvals/artifacts: Atlas application database.
- Workflow checkpoints: LangGraph checkpointer.
- Queue state: Redis/BullMQ.
- Source code: Git repository/worktree.
- Large deliverables: storage provider.
- Logs/traces: observability backend, with selected audit events also persisted in PostgreSQL.

## 9. Event architecture

Events drive realtime UI and auditability.

Example event envelope:

```ts
type AtlasEvent<TPayload> = {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  projectId: string;
  occurredAt: string;
  actor: {
    type: "user" | "agent" | "system";
    id: string;
  };
  correlationId: string;
  causationId?: string;
  payload: TPayload;
};
```

Examples:
- `project.created`
- `project.phase_changed`
- `task.created`
- `task.assigned`
- `task.started`
- `task.completed`
- `task.failed`
- `agent.started`
- `agent.status_changed`
- `agent.tool_started`
- `agent.tool_completed`
- `agent.completed`
- `agent.failed`
- `approval.requested`
- `approval.approved`
- `approval.rejected`
- `workspace.created`
- `artifact.created`
- `deployment.started`
- `deployment.completed`
- `deployment.failed`

### 9.1 Reliable event delivery

For important state changes, use a transactional outbox pattern:
1. Commit the business record and outbox event in one database transaction.
2. A publisher reads pending outbox rows.
3. Publish to Socket.IO and/or queue.
4. Mark the outbox row delivered.
5. Consumers deduplicate using `eventId`.

Do not rely on an in-memory event emitter as the only record of important events.

Implemented (ADR-012): the durable event tables (`workflow_events`, `task_events`, `agent_events`) are the outbox; each row commits in the same transaction as its change. A publisher tails them by `sequence`, delivers late-committing rows without duplicates (it waits for gaps before advancing), and pushes notifications through the Socket.IO gateway. Clients deduplicate by `eventId`.

### 9.2 Realtime UI

- Socket.IO sends event notifications.
- On initial load/reconnect, UI fetches authoritative state through the API.
- Events update local presentation state.
- UI must tolerate missed, repeated, and out-of-order events.
- Include event IDs and timestamps; use sequence/version numbers where ordering is important.

Implemented (ADR-012): events carry `stream`, `sequence`, and the `subject` to re-fetch. The office re-fetches on relevant events (debounced), applies only the newest response, merges timelines by event id, and re-fetches everything after every reconnect or `atlas:resync`. `GET /projects/:projectId/events` serves the same envelopes as a timeline.

## 10. 3D office architecture

Use Three.js within the Vue office app. Prefer an orthographic camera and an isometric-style layout for the initial office.

### 10.1 Scene layers

- Environment: floor, walls, lighting, room geometry.
- Furniture: desks, chairs, monitors, meeting tables.
- Avatars: reusable rigged characters.
- Interaction: raycasting/picking, hover, selection.
- UI overlays: agent status, task labels, room navigation.
- Animation controller: maps canonical agent states to animation clips.

### 10.2 Rooms

- Executive office: project manager and human approvals.
- Design studio: UI/UX designer.
- Engineering room: developer agents.
- QA lab: QA and code review.
- DevOps area: infrastructure work.
- Meeting room: collaboration/review visualizations.

### 10.3 State-to-animation mapping

| Canonical status | Suggested animation |
|---|---|
| idle | seated idle |
| thinking/planning | thinking or reading |
| working | typing |
| testing | inspecting monitor |
| reviewing | reading/reviewing |
| waiting | waiting at desk |
| blocked | concerned/attention indicator |
| completed | brief celebration, then idle |
| failed | alert indicator, then idle |
| offline | avatar inactive |

Animations are presentation only. Never use an animation as evidence that a task is running or complete.

### 10.4 Performance

- Reuse geometries/materials and avatar rigs.
- Use instancing for repeated furniture where useful.
- Lazy-load room assets.
- Keep texture sizes and polygon counts controlled.
- Provide a non-3D dashboard fallback.
- Respect reduced-motion preferences.
- Measure frame rate on the target MacBook before adding visual complexity.

Implemented (ADR-013): `apps/office/src/office3d`. The office GLB and a skinned avatar GLB (seven-bone rig, one clip per §10.3 state) are generated from code and committed; a test fails when they are stale, and the runtime validates their node, bone, material, and clip conventions so hand-made models can replace them. Avatar state is derived only from persisted agent runs (`derivePresence`); a finished run shows `completed`/`failed` for 8 s after its `endedAt`, roles Atlas cannot run yet are shown inactive. Furniture is instanced and each avatar takes two draw calls; reduced motion renders a still pose on demand. Measured on the target MacBook (Apple M4, pixel ratio 2): 60 fps, p95 16.8 ms, 53 draw calls, ready in 240 ms. The floor plan is the non-3D mode and the automatic fallback when WebGL 2 or the assets are unavailable.

## 11. Workspace and execution security

### 11.1 Workspace abstraction

```ts
interface WorkspaceProvider {
  create(input: CreateWorkspaceInput): Promise<Workspace>;
  execute(workspaceId: string, input: CommandInput): Promise<CommandResult>;
  getStatus(workspaceId: string): Promise<WorkspaceStatus>;
  destroy(workspaceId: string): Promise<void>;
}
```

Initial implementation: `LocalDockerWorkspaceProvider`.

Future implementations: VM-backed sandbox, cloud task, or remote worker provider.

### 11.2 Isolation baseline

- One isolated workspace/container per project execution boundary; use separate worktrees/branches for concurrent tasks.
- Non-root user.
- No privileged mode.
- No Docker socket mount.
- No host home, SSH, cloud, or Atlas secret mounts.
- Read/write mount only for the assigned workspace.
- CPU, memory, process, disk, and wall-clock limits.
- Network disabled by default or routed through an allowlisting proxy.
- Controlled package installation and credential injection.
- Capture command, exit code, duration, and bounded stdout/stderr.
- Destroy ephemeral containers after use; preserve source/artifacts as configured.

Docker containers are not a perfect hostile-code sandbox. Use stronger VM isolation before running arbitrary third-party code at scale.

Implemented (ADR-009, ADR-010), verified by integration tests against a real Docker daemon: non-root user, `--network none`, `--cap-drop ALL`, `no-new-privileges`, read-only root filesystem with a size-limited `/tmp`, CPU/memory/pids limits, the workspace as the only mount, and no host environment. The QA browser container joins only the workspace's network namespace (loopback, no external network), mounts only a fresh artifacts directory (never source), and runs with the same hardening. The disk quota is a soft check.

### 11.3 Tool authorization

Tool schemas must validate inputs. Authorization must be enforced server-side based on:
- Agent identity and role.
- Project membership.
- Task assignment.
- Workspace identity.
- Allowed paths/commands.
- Current approval state.
- Resource and budget limits.

Prompts are not security controls.

Implemented (ADR-009): `ToolExecutor` checks every call against persisted state (allowlist, `canModifySource`, run and task assignment, workspace ownership, tool-call limit) and records it in `tool_calls`; calls that cannot be recorded fail closed.

Hardening (ADR-016): the command policy also checks paths hidden in `--flag=value` arguments and refuses output-writing options of read-only tools, git helper programs, and taking over another task's branch; git hooks never run (`core.hooksPath=/dev/null` in the image); provisioning is serialised per workspace with an advisory lock; files changed by developer runs and every delivered tree are scanned for credentials (tasks are blocked and deliveries refused on a finding); workspace files are deleted only by an owner-confirmed, audited purge run in a throwaway no-network container; containers of destroyed workspaces are removed at startup. Every API route is covered by an automated authentication test.

## 12. Agent definition contract

Each agent definition should contain:
- Stable key and role.
- Versioned system instructions.
- Model provider/model identifier.
- Input and output Zod schemas.
- Tool allowlist.
- Permission policy.
- Iteration/tool/time/token/cost limits.
- Completion criteria.
- Evaluation suite.

Use a provider-neutral execution interface. Provider adapters must document capabilities such as streaming, cancellation, session continuation, and usage reporting.

## 13. Observability

Use:
- Pino for structured application logs.
- OpenTelemetry for traces, metrics, and context propagation.
- LangSmith optionally for LangGraph trace inspection.
- PostgreSQL records for durable agent/task/tool/audit history.

Every execution should be correlatable using:
- `projectId`
- `workflowRunId`
- `agentRunId`
- `taskId`
- `correlationId`
- `traceId`

Track:
- Agent run success/failure and duration.
- Tool call count, failures, and latency.
- Queue depth and job age.
- Worker heartbeat and availability.
- Model token usage and estimated cost.
- Workflow pause/recovery behavior.
- QA pass rate and defect reopen rate.
- Workspace CPU/memory/disk and lifecycle failures.

Never log API keys, access tokens, passwords, or full sensitive environment variables.

Implemented (ADR-014): `packages/observability` provides Pino options (secret redaction; `trace_id`/`span_id` on every line), OpenTelemetry tracing and metrics, and component heartbeats. One trace runs from the API request (W3C `traceparent` honoured, `x-trace-id` returned) through workflow segments and graph steps, agent runs, model calls and coding runs, to every tool call; runs and tool calls store their trace id, and workflows link resumed work to the trace that started them. Spans are stored in `trace_spans` for the office's trace view (routine successful GET reads skipped; pruned after `SPAN_RETENTION_DAYS`) and exported over OTLP only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Prompts, outputs, file contents, and command output are never span attributes. LangSmith is opt-in (`LANGSMITH_TRACING=true` with a key) and otherwise forced off. Each in-process component (API, workflow engine, realtime publisher, developer and QA executors, run monitor) writes a heartbeat per process instance; a heartbeat is stale after three missed intervals. The run monitor fails orphaned runs (their instance stopped beating) as retryable and reports stalled runs once (`agent.stalled`). Queue metrics are runs and workflows in progress, since the orchestrator still runs in the API process. The office's Monitoring page reads all of this from PostgreSQL, so it needs no collector.

## 14. Initial local topology

Suggested local development ports:

| Service | Port |
|---|---:|
| Vue/Vite office | 5173 (`pnpm dev:office`; proxies `/api` and `/socket.io` to the API) |
| Fastify API | 3000 |
| PostgreSQL | 5442 (host) → 5432 (container); see ADR-003 |
| Redis | 6379 |
| Optional telemetry collector | 4317/4318 |

Bind database ports to `127.0.0.1` for local development. Do not expose them on the LAN unless deliberately configured.

Run office, API, orchestrator, and worker as local Node processes initially. Run PostgreSQL and Redis with Docker Compose. Agent project code runs in restricted containers.

## 15. Future AWS direction

Do not implement cloud deployment in the first MVP, but preserve provider boundaries.

Prepared, not deployed (ADR-017): container images (`infrastructure/docker`), S3 artifact storage, file-based secrets, remote workspaces, and Terraform (`infrastructure/terraform`) for the mapping below. Workers run on dedicated EC2 workspace hosts (workspaces need Docker), with egress only through AWS Network Firewall (domain allowlist) and VPC endpoints. CI runs on pull requests; deploys are manual per GitHub environment; infrastructure is applied by an operator from a reviewed plan.

Potential future mapping:

| Atlas capability | AWS direction |
|---|---|
| Office static frontend | S3 + CloudFront |
| API/orchestrator | ECS Fargate |
| Workers | ECS tasks or isolated compute |
| Database | RDS PostgreSQL |
| Redis | ElastiCache |
| Artifacts | S3 |
| Images | ECR |
| Secrets | Secrets Manager |
| Logs/metrics | CloudWatch + OpenTelemetry |
| DNS/TLS | Route 53 + ACM |

Coding workloads require controlled outbound access to model providers, source control, and package registries. Plan egress, credentials, and sandbox isolation deliberately; do not assume NAT-free networking will work without additional design.

## 16. Architecture decision records

Create `docs/adr/ADR-NNN-title.md` for material changes.

Each ADR should include:
- Context.
- Decision.
- Alternatives considered.
- Consequences.
- Date/status.

Recorded so far (see `docs/adr/README.md`): ADR-001 baseline stack; ADR-002 monorepo conventions; ADR-003 PostgreSQL host port; ADR-004 persistence conventions; ADR-005 storage adapter; ADR-006 agent execution and provider adapter; ADR-007 LangGraph planning workflow; ADR-008 tasks, delegation, and agent registry; ADR-009 workspace broker, Docker isolation, and coding runtime (Claude Agent SDK); ADR-010 QA browser, defects, and feedback loop; ADR-011 local owner authentication; ADR-012 realtime event delivery and the office; ADR-013 3D office and asset pipeline; ADR-014 observability, budgets, and agent evaluations; ADR-015 website factory, templates, and delivery packages; ADR-016 reliability and security hardening; ADR-017 remote execution and AWS readiness (proposed).

Record decisions such as:
- Selecting LangGraph.js.
- Choosing local Docker as the first workspace provider.
- Selecting the first coding runtime.
- Event delivery/outbox implementation.
- Authentication approach.
- Storage abstraction.
- 3D asset pipeline.
