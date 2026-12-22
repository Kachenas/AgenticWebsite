# ADR-014: Observability, budgets, and agent evaluations

- **Status:** Accepted
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approved 2026-12-22)

## Context

Phase 9 makes Atlas measurable and debuggable (IMPLEMENTATION_PLAN.md Phase 9). ARCHITECTURE.md
§13 calls for three things:

- Pino logs, OpenTelemetry traces and metrics, and optional LangSmith;
- correlation by `projectId`, `workflowRunId`, `agentRunId`, `taskId`, `correlationId`, and
  `traceId`;
- tracking of runs, tool calls, queues, heartbeats, usage, and cost.

AGENTS.md §10 asks for agent evaluation suites with regression cases. The acceptance criteria
are:

- a task can be traced across the API, workflow, worker, agent, and tool calls;
- run costs can be attributed to a project;
- worker failures and stale heartbeats are visible;
- budget exhaustion stops or pauses work predictably;
- evaluation results are repeatable and stored.

Atlas is local-first and single-owner. The orchestrator and the "workers" (developer and QA
executors) run inside the API process (ADR-007). No telemetry backend is assumed to be running,
and no live model calls are made until all phases are complete.

## Decision

1. **New package `@atlas/observability`.**
   - **Pino logger options:** secret redaction for headers, tokens, keys, and passwords, at any
     depth. A mixin adds `trace_id` and `span_id` to every line written inside a span.
   - **OpenTelemetry set-up:** the 3.x SDK, AsyncLocalStorage context, and W3C `traceparent`.
   - **`withSpan` helper:** control-flow errors, such as a workflow waiting for a human or a
     cancellation, are not recorded as failures.
   - **Shared instruments and heartbeats:** the metric instruments (`atlasMetrics()`) and a
     `HeartbeatRegistry`.
2. **Spans are stored locally, and exported only when configured.**
   - Finished spans are written to a new `trace_spans` table. Atlas ids are copied into indexed
     columns.
   - Routine successful single-span GET reads are skipped, because the office polls often.
     Spans are pruned after `SPAN_RETENTION_DAYS` (default 7).
   - With `OTEL_EXPORTER_OTLP_ENDPOINT` set, traces and metrics are also exported over OTLP/HTTP.
     Unset, nothing leaves the machine.
   - Attributes are bounded scalars. Prompts, model outputs, file contents, and command output
     are never recorded.
3. **Trace propagation from request to tool call.** A task's execution forms one trace:

   ```text
   HTTP server span (incoming traceparent honoured; x-trace-id returned)
   └─ workflow.segment / workflow.node <step>     (planning, ADR-007)
   │  └─ agent.run project-manager → model.call <model>
   └─ agent.run full-stack-developer | qa-engineer    (in-process worker, ADR-009/010)
      ├─ coding.run <model> / browser.run
      └─ tool workspace.<name>                        (every ToolExecutor call)
   ```

   - **Persisted ids:** runs record `agent_runs.trace_id` and tool calls record
     `tool_calls.trace_id` and `span_id`, so durable records and traces join.
   - **Workflows:** a workflow stores the `traceparent` of the request that started it. Later
     segments, such as an approval or a recovery after a restart, link back to it.
   - **Tool calls:** coding runtimes may call tools outside the run's async context, so tool
     spans take their parent from the context captured when the executor was created.
   - **Querying:** `GET /tasks/:id/trace` returns every trace that touched a task;
     `GET /traces/:id` returns one trace.

4. **LangSmith is opt-in.** It is enabled only by `LANGSMITH_TRACING=true` together with
   `LANGSMITH_API_KEY`, which startup validation requires. Otherwise the API forces the LangGraph
   tracing variables off, so a stray shell variable cannot send workflow data out. Enabling it is
   logged as a warning, because inputs and outputs then leave the machine.
5. **Metrics** (exported only with an OTLP endpoint):
   - `atlas.agent_runs` and `atlas.agent_run.duration`, by agent and status;
   - `atlas.tool_calls` and `atlas.tool_call.duration`, by tool and status;
   - `atlas.model.tokens` and `atlas.model.cost`, by provider and model;
   - `atlas.budget.stops`.

   The monitoring view reads the same facts from PostgreSQL, so it works without a collector.

6. **Heartbeats and stuck runs.**
   - **Heartbeats:** each component writes a `component_heartbeats` row every
     `HEARTBEAT_INTERVAL_MS`, keyed by component and process instance. The components are the
     API, the workflow engine, the realtime publisher, the developer and QA executors, and the
     run monitor.
     - Each row records a status: `ok`, `degraded`, `failed`, or `stopped`.
     - A probe that throws marks its component `failed`.
     - A heartbeat is stale after three missed intervals.
     - A clean shutdown records `stopped`.
   - **Run ownership:** runs record their owning `instance_id` and a `last_activity_at`, which
     each status change or tool call updates.
   - **Run monitor:** every `RUN_MONITOR_INTERVAL_MS`, the run monitor does three things:
     - it fails **orphaned** runs, whose owning instance no longer beats, as `interrupted` /
       `orphaned` (retryable, audited);
     - it reports **stalled** runs, silent for `STALLED_RUN_MINUTES`, with one `agent.stalled`
       event and leaves them running;
     - it prunes old spans.
   - **Startup recovery:** recovery now spares runs owned by a live instance.
7. **One budget rule for every agent.**
   - **The rule:** before any agent work starts, the project's estimated spend must be below its
     limit: `projects.budget_usd` (migration 0007), else `DEFAULT_PROJECT_BUDGET_USD`.
   - **Exhaustion:** new work is refused with `budget_exceeded` (HTTP 409), and planning steps
     wait for a human retry.
   - **Developer runs:** capped at the smaller of the remaining budget and the agent's
     `limits.maxEstimatedCostUsd` (set to $5). The coding runtime enforces the cap.
   - **Project Manager and QA:** bounded by their call and output-token limits instead.
   - **Warning:** shown at 80%.
   - **Visibility:** `GET /projects/:id/budget` reports spend, limit, unpriced calls, and pricing
     versions.
   - **Changing a budget:** `PUT` is an owner-only, audited protected action (AGENTS.md §9).
   - **Attribution:** spend is attributed per project, agent, provider, model, and pricing
     version from `model_usage`.
8. **Agent evaluations: `@atlas/evaluations`.**
   - **Suites:** versioned datasets with deterministic graders.
     - `eval.project-manager.v1` (7 cases): plan quality, ambiguous brief, conflicting
       requirements, prompt injection, repair, unrecoverable output, and provider timeout.
     - `eval.qa-engineer.v1` (4 cases): criteria coverage, off-origin navigation, injection, and
       honest uncovered reporting.
   - **Replay mode:** feeds each case's reference replies through the agent's real validation and
     repair code, so results are exactly repeatable. A run's `fingerprint` hashes every verdict
     and output.
   - **Storage:** results go to `evaluation_runs` and `evaluation_results`, via `pnpm eval` or the
     API's `/evaluations`.
   - **Live mode:** requires `--live` and `ATLAS_EVAL_ALLOW_LIVE=1`, and is deferred with the
     other live runs.
9. **Monitoring in the office.** A Monitoring page shows:
   - components and their freshness;
   - work in progress and stuck runs;
   - per-agent runs, failures, and p50/p95 duration;
   - per-tool calls, failures, denials, and p95 latency;
   - spend against budgets, by project and by agent and model;
   - recent traces, as a waterfall;
   - the latest evaluation results, with repeatability against the previous run.

   Projects show a budget panel. Task detail links to the task's traces.

## Alternatives considered

- **Require a collector (Jaeger or Tempo) for traces.** Rejected for local-first use: one more
  service to run, and nothing to show when it is down. OTLP export remains available.
- **Auto-instrumentation (`@opentelemetry/auto-instrumentations-node`).** It would produce many
  low-value spans (every SQL query and HTTP hop), add a large dependency surface, and patch
  modules at load time. Manual spans at Atlas boundaries carry the ids that matter.
- **A separate worker process with BullMQ queue metrics now.** The orchestrator still runs in
  the API process (ADR-007). "Queue" metrics are therefore runs and workflows in progress.
  Heartbeats already model components per instance, so a worker process can be added without
  changing the monitoring model.
- **Auto-cancel stalled runs.** Rejected: a live owner may still finish, and the run's own
  timeout stops it. Only runs whose process is gone are failed.
- **LLM-graded evaluations.** Not repeatable and they cost money. Deterministic graders come
  first; model-graded checks can be added to live mode later, with human review.

## Consequences

- **Dependencies:**
  - OpenTelemetry 3.2 and `pino` (in `@atlas/observability`);
  - `@atlas/evaluations`.
- **Migration 0007:**
  - new tables: `trace_spans`, `component_heartbeats`, `evaluation_runs`,
    `evaluation_results`;
  - new columns: `projects.budget_usd`, `agent_runs.{trace_id, instance_id,
last_activity_at}`, `tool_calls.{trace_id, span_id}`, and `workflow_runs.traceparent`.
- **Security and privacy:**
  - Spans and logs exclude content and secrets. Redaction is a safety net, not permission.
  - LangSmith and OTLP export are opt-in.
  - Budget changes are owner-only and audited.
- **New settings:** `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `SPAN_RETENTION_DAYS`,
  `HEARTBEAT_INTERVAL_MS`, `RUN_MONITOR_INTERVAL_MS`, and `STALLED_RUN_MINUTES`.
  `LANGSMITH_TRACING` and `LANGSMITH_API_KEY` are now validated, and empty values mean unset.
- **Follow-ups:**
  - evaluation suites for the Designer, Architect, Reviewer, and Developer, once they execute or
    a workspace harness exists;
  - a per-run cap for the Project Manager and QA, which needs provider-side usage before each
    call;
  - collector dashboards;
  - running the stuck-run monitor in a dedicated worker process when one exists.
