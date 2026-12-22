# ADR-010: Independent QA browser, defects, and the bounded feedback loop

- **Status:** Proposed — awaiting project owner approval
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approval)

## Context

Phase 6 must verify generated websites independently and support bounded defect repair
(IMPLEMENTATION_PLAN.md Phase 6). The acceptance criteria are:

- QA can test a running website;
- each acceptance criterion is pass, fail or not run;
- defects carry reproduction steps and evidence;
- the developer receives defect references, not vague summaries;
- QA verifies fixes independently;
- the workflow stops at configured retry and budget limits.

The agent rules (AGENTS.md §4.5) say QA must not modify source, must not mark unexecuted tests as
passed, and must not accept a developer's claims as evidence.

Phase 5 workspaces have no network (ADR-009), so a browser has to reach the preview some other
way. The documents also don't define:

- how the browser reaches the preview;
- who executes the tests;
- what a defect is;
- how the loop is orchestrated.

## Decision

1. **The preview runs inside the workspace.**
   - The broker starts a preview of the task worktree in the workspace container, bound to
     `127.0.0.1`. It is either a built-in static server (`static-server.mjs`: serves only from
     the realpath of the root, GET and HEAD only, never `.git`) or `npm run <script>` with
     `PORT`.
   - It runs detached in its own session with a pid file, so it can be stopped reliably.
   - Nothing is published to the host or the network.
2. **A separate QA browser container, sharing only the workspace's loopback.**
   - Image: the official Playwright image (`v1.66.1`) plus a pinned `playwright-core` and the
     runner script. The tag is a hash of the build context.
   - Network: `docker run --network container:<workspace>`, so the browser sees the preview at
     `127.0.0.1` and has no route anywhere else. The runner also aborts every request to another
     origin.
   - Hardening: non-root `pwuser`, `--cap-drop ALL`, `no-new-privileges`, a read-only root
     filesystem with a tmpfs, and CPU, memory and pids limits.
   - Mounts: only a fresh artifacts directory. **The source is never mounted**, so QA cannot
     modify it.
3. **The agent plans and Atlas executes.**
   - The QA agent writes a test plan in a closed, declarative step language: `goto` (same-origin
     paths only), click, fill, press, select, expect visible/hidden/text/title/URL, no console
     errors, no failed requests, and screenshot. Locators are role and name, text, label,
     placeholder, test id, or CSS. There is no free-form script.
   - The plan is validated: criteria are copied exactly, keys are unique, every case starts with
     `goto`, and every open defect's case is kept. One repair is allowed.
   - Atlas runs the plan with Playwright. Each case gets a fresh context, and a trace is kept for
     failed cases.
   - **Pass, fail and not run are derived from browser results, never reported by the agent.**
     A criterion with no case, or whose case could not run, is `not_run`.
4. **Plans are reused.** Verification runs reuse the task's last plan, so the same checks are
   repeated and no model call is made, unless a re-plan is requested or the plan dropped an open
   defect's case.
5. **Evidence and reports.**
   - Screenshots and traces go through the storage adapter into `artifacts`.
   - A `qa_report` document records per-case results, acceptance results, defect changes and
     limitations.
   - Artifact content is served with `nosniff`; traces are served as downloads.
6. **Defects.** Each failing case becomes a `defects` row with:
   - severity, reproduction steps (viewport plus the steps up to the failing one), expected and
     actual, and evidence (artifact ids, console errors, failed requests, report id);
   - a `defect` task: `kind = defect`, with the parent set to the task under test, owned by the
     Developer, `ready`, and with the criterion `QA test case <key> passes: <title>`.

   There is at most one unresolved defect per (task, case), enforced by a partial unique index.
   - **Handoff:** the defect task's handoff references the parent task, the defect and its
     artifacts. The Developer's prompt includes the structured report.
   - **Branch:** fixes go on the **parent's branch**, where QA found the problem.

7. **Verification.** A QA run on the parent task updates each open defect:
   - **Its case passes:** the defect becomes `verified`. Its task is `completed` with QA
     evidence, or `cancelled` if no fix was attempted.
   - **It fails after a fix attempt:** `fixAttempts` goes up and the task is re-opened
     (`in_review → failed → ready`). At `maxFixAttempts` the defect is `escalated` and its task
     is left `failed`.
   - **The parent task completes only when** every criterion passes, every case passed, and no
     defect is open or escalated. The evidence is QA's acceptance results and report.
     TASK_TRANSITIONS is unchanged: the parent stays `in_review` throughout.
8. **The bounded loop (`qa_loops`).**
   - `POST /tasks/:id/qa {autoFix: true}` starts a loop that is reconciled from persisted state
     after every QA or developer run.
   - Each step does one of the following: start the next ready defect fix, or re-verify, or
     finish as `passed`, or **escalate**.
   - It escalates when:
     - a defect is escalated;
     - a fix ends `blocked` or `failed`;
     - the QA-run limit is reached;
     - the budget is exhausted;
     - a step cannot start;
     - QA found nothing to fix but did not pass.
   - Escalation records `task.escalated` and an audit entry, and leaves the task in review for a
     human.
   - Limits are `QA_MAX_RUNS_PER_LOOP` (default 3) and `QA_MAX_FIX_ATTEMPTS` (default 2), plus
     the project budget.
   - On restart, active loops are advanced: they resume where that is safe (e.g. re-verify) or
     escalate (e.g. an interrupted fix that is now blocked).
9. **Concurrency.** QA and the Developer never work on the same branch at once: each refuses to
   start while the other has a non-terminal run on the task or its defects. One QA run per
   project at a time is enforced by the existing per-agent unique index.
10. **Data.** Migration `0005_qa_defects_loops` adds:
    - `tasks.kind`, with a check that defects have a parent;
    - the `defects` and `qa_loops` tables;
    - the outcomes `qa_passed` and `qa_failed`;
    - the documents `qa_test_plan` and `qa_report`;
    - the task events `task.qa_completed`, `task.defect_reported` and `task.escalated`.

    QA runs persist a `qa_verification` input of references only.

11. **Agent definition.** The QA Engineer becomes executable (`qa-verify-v2` adds the plan
    instructions). Its browser tools are implemented by Atlas's runner, not exposed as free-form
    tools.

## Alternatives considered

- **Running Playwright on the host and publishing the preview port** — this needs a network on
  the workspace, so the sandbox could reach out. The browser would also run untrusted site code
  on the host.
- **Putting the browser in the workspace container** — QA would then share the developer's
  filesystem and could modify source. Mixing the two also weakens independence.
- **An internal Docker network between the containers** — workable, but sharing the network
  namespace needs no new network and keeps "no network" literally true.
- **Agent-driven browser tools (click/inspect in a loop)** — more flexible, but the agent could
  narrate results instead of the runner recording them. Deterministic execution of a declarative
  plan makes "never mark unexecuted tests as passed" structural. A richer tool loop can be added
  later behind the same runner.
- **A LangGraph graph for the delivery loop** — ARCHITECTURE.md §6 places workflow decisions in
  LangGraph. The loop here is a persisted reconciliation instead, and the move into LangGraph
  happens with the worker/BullMQ split (ADR-007 §1). Its state, limits and escalations are
  already durable rows, so migrating it is mechanical.

## Consequences

- **Positive**
  - QA is independent in practice: it uses a different container, cannot reach the source, and
    its verdicts come from the browser.
  - Every failure has steps, expectations, screenshots and a trace.
  - The loop stops predictably.
- **Negative**
  - The QA browser image is large (about 2 GB) and is pulled and built on first use.
  - Static previews cover sites without a build step. `npm run` previews need dependencies that
    cannot be installed yet (no approval flow or egress, per ADR-009).
  - Only Chromium is used.
  - On Linux hosts, `pwuser` may not be able to write bind-mounted artifact directories (the
    same caveat as ADR-009).
- **Not yet verified:** QA plans written by a live model. The planner has unit tests with an
  injected provider, and a live run is deferred until all phases are done.
- **Follow-up**
  - Loop state in the dashboard and the approval inbox (Phase 7).
  - Moving the loop into LangGraph with the worker.
  - More viewports and browsers.
  - Accessibility checks (axe).
  - An API-test step type for back-ends (Phase 10 templates).
