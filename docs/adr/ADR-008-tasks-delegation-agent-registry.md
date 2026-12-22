# ADR-008: Tasks, dependencies, delegation, and the agent registry

- **Status:** Proposed — awaiting project owner approval
- **Date:** 2026-12-18
- **Deciders:** Technical lead (proposal); project owner (approval)

## Context

Phase 4 turns an approved plan into delegated, trackable work. IMPLEMENTATION_PLAN.md requires:

- tasks and dependencies created from the approved plan;
- cycle rejection;
- assignment and status transitions;
- an agent registry under the AGENTS.md §3 contract;
- Designer and Architect definitions (Reviewer and QA "basic");
- structured handoffs that give agents only relevant context;
- events and audit records.

The documents don't define the exact task lifecycle, what evidence completion needs, which
roles get registered before they can execute, or what "relevant context" means for a handoff.

## Decision

1. **Task creation happens when a plan is approved.** The workflow's `finalize` step creates
   the tasks in the same transaction that activates the project.
   - Creation is idempotent per plan: a unique index on `(source_document_id, plan_key)` means a
     re-executed step finds the tasks already there.
   - The plan is validated again before anything is written: unique ids, known dependencies, no
     self-dependency, acyclic, and every task has acceptance criteria.
   - Each task's owner is its `suggestedRole` mapped to a registered agent.
   - Tasks with no dependencies start `ready`; all others start `pending`.
2. **Dependencies** live in `task_dependencies`, with a composite primary key and a
   `task_id <> depends_on_task_id` check.
   - Edits are serialised per project with a lock on the project row.
   - A new edge is rejected if it would close a cycle (breadth-first search over existing
     edges). The error names the cycle, e.g. `T2 → T3 → T2`.
   - Edges can only change while a task is `pending`, `ready` or `blocked`.
   - Adding an incomplete dependency moves a `ready` task back to `pending`; removing the last
     incomplete one makes it `ready`.
3. **Lifecycle:** an explicit transition table in `@atlas/contracts` (`TASK_TRANSITIONS`).
   `completed` and `cancelled` are terminal.
   - A task can become `ready` or `in_progress` only when all its dependencies are `completed`.
   - When a task completes, each dependent whose dependencies are now all complete moves from
     `pending` to `ready` in the same transaction.
4. **Completion requires evidence:** one `pass` result per acceptance criterion, matched by its
   exact text, plus optional deliverable references. `fail` and `not_run` results, or a missing
   criterion, are rejected with per-criterion issues. This enforces "agents cannot self-certify".
5. **Agent registry (`@atlas/agents`):**
   - All seven AGENTS.md roles are registered under a Zod-validated `agentDefinitionSchema`, and
     the registry fails fast if any definition is invalid.
   - Each definition carries a versioned prompt, input and output schema ids, allowed tools,
     permission policy, limits, completion criteria and an evaluation suite id.
   - `executionEnabled` is true **only for the Project Manager**. The Designer, Architect, QA
     and Reviewer have prompts and deliverable schemas but are not executed yet; the Developer
     and DevOps definitions are registered so plan tasks always have an owner.
   - `canModifySource` is true only for the Developer (PROJECT.md §6). Every definition is
     written to the `agents` table at startup, together with its version.
6. **Handoffs (AGENTS.md §6):** `buildHandoff(taskId)` returns an `agentTaskInputSchema` envelope.
   - Context references: the approved requirements and plan, plus each **direct** dependency's
     task, deliverable references and artifacts.
   - Excluded: the brief, the clarification history, transitive dependencies, and unrelated
     tasks.
   - Constraints: the plan's exclusions, and whether the role may modify source.
   - Permission scope comes from the registry. `workspaceId` is null until Phase 5.
7. **Events and audit:** `task_events` records each task's creation, assignment, status changes
   and dependency edits, each with its actor. Every command also writes an `audit_logs` entry in
   the same transaction.
8. **Who executes transitions in Phase 4:** the human supervisor, through the API. Agent-driven
   transitions arrive with execution (Phase 5 onward), through the `task.update` tool and the
   same service, so the evidence rule applies to agents too.

## Alternatives considered

- **Creating tasks on a separate "start execution" command:** that adds a step after approval
  without changing what gets created. Approval is already the human gate.
- **Including transitive dependency outputs in handoffs:** more context, but it works against
  "only relevant context". An agent that needs more can request it later through tools.
- **Completing without evidence and leaving verification to QA:** violates the requirement
  that agents provide evidence.
- **Registering only roles that can execute:** plan tasks for the Developer or DevOps would
  have no owner.

## Consequences

- An approved plan is now directly actionable: every task has an owner, acceptance criteria
  and a dependency-ordered status.
- Running specialist agents on tasks needs a dispatcher plus workspaces and artifacts (Phase 5)
  and browser QA (Phase 6). The definitions, schemas and handoffs are ready for it.
- Criteria are matched by exact text, so agent output must echo them verbatim. The prompts
  tell agents to report against the given criteria.
