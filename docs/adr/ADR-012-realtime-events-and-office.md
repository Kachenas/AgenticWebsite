# ADR-012: Realtime event delivery and the office application

- **Status:** Proposed — awaiting project owner approval
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approval)

## Context

Phase 7 builds the Vue office with Socket.IO subscriptions, reconnect, and state
resynchronization (IMPLEMENTATION_PLAN.md Phase 7). The acceptance criteria are:

- statuses reflect persisted backend state;
- the UI recovers after a reconnect by fetching current state;
- repeated or out-of-order events do not corrupt the display.

ARCHITECTURE.md §9.1 asks for a transactional outbox, with consumers deduplicating by `eventId`.
§9.2 says Socket.IO sends notifications, and the UI fetches authoritative state through the API.

Atlas already writes `workflow_events`, `task_events` and `agent_events` in the same transaction
as each change they describe.

## Decision

1. **The event tables are the outbox.**
   - No second outbox table: the durable event rows are committed atomically with the change and
     are never the only copy of business state.
   - Migration `0006` gives `agent_events` an identity `sequence`, as the other two tables
     already have, and indexes all three.
2. **The publisher tails the streams by sequence.**
   - It runs in the API process and polls every 250 ms.
   - It starts at the current end of each stream; clients load existing state from the API.
   - Identity values are assigned at insert time, not commit time, so a slow transaction can
     commit sequence N after N+1 is visible. The publisher therefore delivers rows as soon as
     they are visible, in any order, and advances its watermark only over contiguous delivered
     sequences.
   - A missing sequence is waited for (`gapGraceMs`, 60 s) and then skipped; it is usually a
     rollback. One publisher never emits an event twice.
   - When polling recovers from an error, it broadcasts `atlas:resync`.
3. **Envelope.**
   - ARCHITECTURE.md §9's `AtlasEvent`: `eventId`, `eventType`, `schemaVersion`, `projectId`,
     `occurredAt`, actor, correlation id and payload.
   - Plus `stream`, `sequence` and `subject`, the entity to re-fetch.
   - `GET /projects/:id/events` serves the same envelopes as a timeline.
4. **Gateway.**
   - Socket.IO is on the API server at `/socket.io` and authenticated as in ADR-011.
   - Sockets join `all`, and may subscribe to `project:<id>` rooms.
   - Messages are notifications only.
5. **The client re-fetches; events are hints.** The office's `useLive` follows these rules:
   - **Initial load:** state comes from the API.
   - **On a relevant event:** de-duplicate by `eventId`, then do a debounced re-fetch.
   - **On every (re)connect and `atlas:resync`:** re-fetch everything on screen.
   - **Only the newest request's response is applied ("latest wins"),** so slow responses
     cannot regress state.
   - **The timeline merges events by id and sorts them by time and sequence,** so repeated or
     out-of-order delivery yields the same list.
6. **Office application (`apps/office`).**
   - Vue 3, TypeScript, Vite and vue-router.
   - Responses are validated with the shared Zod contracts (`@atlas/contracts`).
   - No HTML from data is ever rendered (`vue/no-v-html` is an error).
   - Views:
     - sign-in;
     - projects (list and create);
     - project:
       - **overview:** brief, clarification answers, requirements and plan review, and the
         approve, revise or reject decision;
       - **tasks:** a board with run-developer and run-QA actions, and a detail panel with
         criteria, defects and evidence, the QA loop, runs and history;
       - **activity** timeline;
       - **artifacts**;
     - approval inbox;
     - agent directory, with status derived from runs.
   - New read endpoints: `GET /approvals`, `GET /agents/:key/runs`, `GET /projects/:id/events`
     and `GET /projects/:id/artifacts`.
7. **Verification.** A browser end-to-end test (`pnpm test:e2e`) runs the built office in the QA
   browser image against the real API:
   - sign-in;
   - brief, clarifications, plan review and approval;
   - a live update without reload;
   - recovery after a reconnect during which no event was published;
   - the timeline, inbox and agent directory;
   - an anonymous approval decision returning `401`;
   - sign-out.

## Alternatives considered

- **A separate `outbox` table written alongside each change** — every writer would need changing,
  and it would duplicate the event tables that already commit atomically.
- **PostgreSQL LISTEN/NOTIFY triggers** — commit-ordered and low-latency, but notifications are
  lost while the listener is disconnected and need triggers in migrations. Polling with gap
  handling is simpler and testable; NOTIFY can be added later as a wake-up signal.
- **Pushing full state over the socket** — duplicates API authorization and validation, and
  makes ordering and duplicates harder. Notifications plus re-fetch keep the API authoritative.
- **Pinia** — not needed yet; small composables suffice.

## Consequences

- **Positive**
  - Missed, repeated or reordered notifications cannot leave the UI wrong for longer than the
    next event or reconnect.
  - The database stays the only source of truth.
- **Negative**
  - Polling adds a few small queries per tick.
  - A transaction that commits more than 60 s after a later one is not notified; clients still
    see it on their next refresh or reconnect.
  - Projects and QA-loop changes without an event row (e.g. project creation) appear on
    navigation or refresh rather than instantly.
- **Not yet built:** the office is not served by the API in production. It runs with
  `pnpm dev:office` or `vite preview`, behind the same proxy rules. Static hosting comes with
  deployment (Phase 12).
- **Follow-up**
  - Project-scoped rooms in the UI.
  - Optional LISTEN/NOTIFY wake-ups.
  - Accessibility review and keyboard navigation.
  - The 3D office (Phase 8) reuses `useLive` and the event stream.
