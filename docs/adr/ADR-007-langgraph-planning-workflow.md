# ADR-007: LangGraph planning workflow, embedded orchestrator, and human approval

- **Status:** Accepted (decision 1 is an approved, temporary deviation from ARCHITECTURE.md §14)
- **Date:** 2026-12-18
- **Deciders:** Technical lead (proposal); project owner (approved 2026-12-18)
- **Supersedes:** ADR-006 decisions 8, 10 and 13 (in-process planning runs and clarification runs)

## Context

Phase 3 makes the planning flow durable and resumable. The flow is brief → clarification →
plan → human approval, with revision and rejection paths, pause/resume/cancel, and recovery
after a restart. PROJECT.md §2 fixes LangGraph.js for orchestration with a PostgreSQL
checkpointer. ARCHITECTURE.md §14 describes the orchestrator as its own local Node process.

## Decision

1. **The orchestrator is embedded in the API process for now.**
   - `@atlas/orchestrator` (`services/orchestrator`) is a library; the API constructs one
     `WorkflowEngine`.
   - A separate orchestrator process needs a command channel (BullMQ, as planned for workers),
     which arrives with the worker service. The engine's command API (`start`,
     `submitClarifications`, `decide`, `pause`, `resume`, `cancel`, `retry`, `recover`,
     `shutdown`) is the seam that move will use.
2. **Graph `project-planning` v1:**
   - Steps: `intake → analyze → (await_clarification | await_retry → analyze) → request_approval → await_approval`.
   - Approved → `finalize` (project becomes `active`). Revision requested → `analyze` with the
     feedback. Rejected → `close_rejected`.
   - State holds ids and small values only (ARCHITECTURE.md §4.3).
3. **Checkpointing:**
   - Uses `@langchain/langgraph-checkpoint-postgres` (`PostgresSaver`) in a dedicated `langgraph`
     schema, migrated by its own `setup()`. Drizzle owns `public`, so the two never collide.
   - The workflow's `thread_id` is its `workflow_runs.id`.
   - Execution uses **`durability: "sync"`**: each step's checkpoint is persisted before the next
     step starts, and `getState()` never trails the stream. (The default, `async`, produced stale
     reads in testing.)
4. **Human input uses LangGraph `interrupt()`** with typed payloads:
   - The payloads are `clarification`, `approval`, `retry` and `paused`.
   - Resume values are validated with Zod inside the step.
   - The payload is mirrored onto `workflow_runs.pending_action` for queries. The checkpointer
     remains the source of truth for execution.
5. **Idempotency.** A step re-runs from the top on resume or recovery, so every side effect
   tolerates repetition:
   - Agent runs are keyed by `(workflow_run_id, workflow_step, attempt)`. A completed attempt is
     reused, so no second model call is made; a crash-interrupted attempt is retried as attempt + 1.
   - Approval creation is "ensure pending for this target". Project activation is idempotent.
6. **Duplicate and concurrent commands:**
   - Every resume first claims the workflow with a guarded `waiting|paused → running` update.
     Decisions also use a guarded `pending → decided` approval update.
   - The loser of a race receives `409 conflict`, and the graph is resumed exactly once.
   - Executions of one workflow are serialised in-process.
7. **Pause is cooperative.** `pause` sets `pause_requested`. The next step that starts calls
   `interrupt({ type: "paused" })`; resume continues from there.
   - A step already running finishes first. Breaking out of the stream was rejected because
     LangGraph may already have started the next step.
   - Pause gates appear only in steps with no other interrupt, so resume values can never be
     matched to the wrong interrupt.
   - A workflow waiting for human input cannot be paused; it is already stopped.
8. **Failures become a human decision.**
   - A failed agent step (provider error, invalid output, timeout, or budget exhausted) moves the
     workflow to `waiting` with a `retry` pending action, rather than failing it.
   - Unexpected engine errors mark the workflow `failed`.
9. **Restarts:**
   - On shutdown, in-flight steps are aborted; their agent runs are marked `interrupted` and the
     workflow stays `running`.
   - On startup, `recover()` re-runs every `running` workflow from its last checkpoint.
   - Waiting and paused workflows need no action.
   - Assumes a single API process.
10. **Timeline:** a new `workflow_events` table records events with a database-assigned order.
    Audit records are kept for start, clarifications, decisions, cancellation and completion.
11. **API:** the `/workflows`, `/approvals` and `/projects/:id/approvals` endpoints replace
    Phase 2's `POST /projects/:id/briefs`, `POST /agent-runs/:id/clarifications` and
    `POST /agent-runs/:id/cancel`. Nothing consumed those yet.
12. **One active planning workflow per project,** enforced by a partial unique index.

## Alternatives considered

- **Separate orchestrator process now:** matches §14, but needs BullMQ command queues and
  cross-process signalling for cancel/pause before any worker exists.
- **Pause by breaking out of `graph.stream()`:** the next step may already be executing, which
  would repeat side effects.
- **A hand-written state machine in Atlas tables:** violates "do not hand-roll a checkpoint
  format" (ARCHITECTURE.md §6.2).
- **Failing the workflow on provider errors:** loses the clarification and approval history;
  a retry decision keeps the workflow and leaves the choice to a human.

## Consequences

- When workers arrive, the engine moves behind a queue and API commands become messages. Guards
  and idempotency keys already make duplicate delivery safe.
- LangGraph checkpoint tables grow with every step. Pruning old checkpoints of completed
  workflows is a later maintenance task.
- The graph version is stored on each workflow; incompatible graph changes need a new version
  and a migration plan for in-flight threads.
