# ADR-006: Phase 2 agent execution — provider adapter and in-process planning runs

- **Status:** Accepted; decisions 8, 10 and 13 superseded by ADR-007
- **Date:** 2026-12-18
- **Deciders:** Project owner (chose async + polling, and Opus 5.5 at high effort); technical lead

## Context

Phase 2 adds the first model provider and the Project Manager agent. A run takes from 30
seconds to a few minutes. LangGraph checkpointing (Phase 3) and BullMQ workers are not in place
yet, but runs must still be observable, bounded, cancellable, and attributable.

## Decision

### Provider adapter (`@atlas/agent-runtime`)

1. A provider-neutral `ModelProvider` interface exposes `generateStructured()`.
   - It returns raw text, a stop reason, token usage, the served model, and an opaque assistant
     turn that can be replayed.
   - Failures are normalised to `ProviderError`, carrying a code, an AGENTS.md §8 failure class,
     and a retryable flag.
2. **`AnthropicProvider`** uses the official `@anthropic-ai/sdk`.
   - It streams and calls `finalMessage()`, so long outputs don't hit HTTP timeouts.
   - Output is structured (`output_config.format`), with the JSON schema derived from the Zod
     wire schema by the SDK's `zodOutputFormat`. Atlas parses and validates the output itself, so
     an invalid response can be repaired instead of throwing.
   - **Server-side refusal fallbacks** are on by default (`fallbacks: "default"`). A refused
     request is retried on a fallback model chosen by refusal category, and the model that
     actually served the response is recorded.
   - Transient failures (429, 5xx, 529, connection) are retried by the SDK, at most two times
     (AGENTS.md §8). Atlas adds no retry loop on top.
   - Credentials are resolved by the SDK (`ant auth login` profile or `ANTHROPIC_API_KEY`).
     Atlas never reads, passes, or logs them.
3. **`FakeProvider`** is a deterministic provider for tests and for offline development
   (`AI_PROVIDER=fake`).
   - In offline mode it returns sample outputs labelled `[sample]` and reports zero usage.
   - It never makes network calls.

### Project Manager (`@atlas/agents`)

4. The definition is versioned (`1.0.0`, prompt `pm-brief-analysis-v1`).
   - The system prompt is static, so it is reproducible and cacheable.
   - The brief and answers are wrapped in delimiters, delimiter-like sequences are neutralised,
     and the prompt tells the model to treat their contents as data, not instructions.
5. The output is one object, `kind: "clarification_needed" | "plan"`, with nullable
   `clarification`, `requirements`, and `plan`. Semantic validation then enforces:
   - unique ids and valid references;
   - acyclic task dependencies;
   - acceptance criteria on every task;
   - consistency between `kind` and the fields that are set;
   - limits on question and task counts.
6. **Bounded autonomy:**
   - Invalid output gets at most one repair call, which replays the previous assistant turn
     unchanged together with the list of problems.
   - After two clarification rounds the agent must produce a plan, recording unknowns as
     assumptions.
   - Refusals and truncation (`max_tokens`) fail without retrying.
7. **Defaults:** `PM_MODEL=claude-opus-5-5`, `PM_EFFORT=high`, `PM_MAX_OUTPUT_TOKENS=32000`.
   Thinking is adaptive; on Opus 5.5 it is always on and effort is the only control.

### Execution (`@atlas/api` `PlanningService`)

8. **Async with polling.** `POST /projects/:id/briefs` stores the brief and creates a queued run
   in one transaction, returns **202**, and executes in the background inside the API process.
   Clients poll `GET /agent-runs/:id`.
9. **Every status change is persisted** with an `agent.status_changed` event in `agent_events`
   (`queued → starting → thinking → working → completed | failed | cancelled`).
   - Transitions are guarded, so a run cancelled mid-flight never flips back to completed.
   - Output documents and the `completed` transition commit together.
10. **Each run is one execution.** Answering clarification questions starts a _new_ run whose
    input references the brief and every previous question/answer pair. Runs stay immutable and
    individually auditable.
11. **Concurrency:** at most one active run per agent per project, enforced by a partial unique
    index (`409 conflict`).
12. **Limits:**
    - Run timeout is `DEFAULT_TASK_TIMEOUT_SECONDS`.
    - Each project has a model-spend budget, `DEFAULT_PROJECT_BUDGET_USD`, checked before a run
      starts (`409 budget_exceeded`).
    - Every model call, including failed ones, is recorded in `model_usage` with a cost estimate
      tagged with its pricing version.
13. **Restarts:** in-process runs cannot survive a restart.
    - On graceful shutdown, in-flight runs are aborted and marked `failed/interrupted`.
    - On startup, any run left active is marked the same way, so the client sees an explicit,
      retryable failure rather than a run that never finishes.
    - This assumes a single API process executes runs.
14. **Audit:** `brief.submitted`, `clarifications.submitted` and `agent_run.cancelled` are
    written to `audit_logs` in the same transaction as the change.

## Alternatives considered

- **Synchronous request** — simplest, but long requests time out and block clients.
- **BullMQ worker now** — durable across restarts, but pulls Phase 3 work forward and adds a
  second process before LangGraph defines the workflow boundaries.
- **Letting the SDK auto-parse structured output** — it throws on invalid output and discards the
  response, which prevents a bounded repair.
- **Forced tool use for JSON** — rejected with a 400 on Claude Opus 5.5; structured outputs are
  the supported path.

## Consequences

- Phase 3 replaces in-process execution with LangGraph nodes and a PostgreSQL checkpointer. The
  provider adapter, agent package, contracts, and persistence carry over unchanged.
- Cost figures are _estimates_ from list prices (`anthropic-2026-11-03`). When a fallback model
  serves a request, the served model's price is used.
- Approval of a plan and creation of task rows are Phase 3/4. The plan lives in documents until
  then.
