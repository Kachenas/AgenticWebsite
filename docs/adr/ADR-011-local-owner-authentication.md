# ADR-011: Local owner authentication and server-side authorization

- **Status:** Proposed — awaiting project owner approval
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approval)

## Context

Phase 7 adds a browser UI, and its acceptance criteria require that "approval actions are
authenticated/authorized server-side" (IMPLEMENTATION_PLAN.md Phase 7). Until now the API had no
authentication: every request acted as a hard-coded `local-user` (ADR-004 §3). ARCHITECTURE.md
§16 lists the authentication approach as a decision to record.

PROJECT.md §4 rules out "a complex multi-user organization/tenant system" for the MVP. Atlas is
local-first and single-user, but a browser UI exposes the API to two threats on the same machine:

- cross-site requests from other web pages (CSRF);
- any local process that can reach the loopback port.

## Decision

1. **One owner, one secret.**
   - `ATLAS_ACCESS_TOKEN` must be at least 32 characters, and the API refuses to start without
     it.
   - The token identifies the single user `owner`, who has the role `owner`.
   - Comparisons are timing-safe.
2. **Sessions.**
   - `POST /auth/session {token}` returns a session cookie (`atlas_session`): HttpOnly,
     `SameSite=Strict`, `Path=/`, expiring after `SESSION_TTL_HOURS` (default 12), and `Secure`
     when every office origin is HTTPS.
   - The cookie value is stateless: `v1.<user>.<role>.<expiry>.<nonce>.<HMAC-SHA256>`, keyed by
     a value derived from the token. Rotating the token invalidates every session.
   - `GET /auth/session` and `DELETE /auth/session` read and clear the session.
3. **Bearer token for scripts.** `Authorization: Bearer <token>` is accepted. It is not an
   ambient credential, so it needs no origin check.
4. **Authenticate everything.** Every route except `/health`, `/ready` and `/auth/session` returns
   `401` without a valid session or bearer token. Socket.IO handshakes use the same credentials.
5. **CSRF defence for cookies.**
   - State-changing requests (POST, PUT, PATCH, DELETE) authenticated by cookie must carry an
     `Origin` in `OFFICE_ORIGIN`; otherwise `403`.
   - Sign-in from a foreign origin is refused.
   - `SameSite=Strict` is a second layer.
6. **Login throttling.** Five failed sign-ins per client per minute, then `429`.
7. **Authorization on the server.** Audit actors are now the authenticated user
   (`{type: user, id: owner}`), not a constant. `requireRole(request, role)` checks a role-grants
   table. Approval decisions require `owner`; agents (which hold no session) cannot decide.
8. **The office** talks to the API through its dev or preview server's same-origin proxy (`/api`,
   `/socket.io`), so the cookie stays first-party. It never stores the token; the cookie is
   HttpOnly.
9. **Tests** construct the app with an explicit `auth: {mode: "disabled", user}`. `auth` is a
   required option, so there is no accidental open mode in the server.

## Alternatives considered

- **No authentication, loopback only** — any web page can make the browser POST to `127.0.0.1`
  (CSRF), and the acceptance criterion would not be met.
- **Token in browser storage, sent as a header** — any XSS reads it. HttpOnly cookies avoid that.
- **OAuth/OIDC or user accounts** — out of scope for a single-user local MVP (PROJECT.md §4).
  The role table and `actorFor` are where multi-user support plugs in later.
- **Server-side session store (Redis)** — revocable per session, but more moving parts. Stateless
  HMAC sessions with short expiry plus token rotation suffice for one owner.

## Consequences

- **Positive**
  - Approval and every other mutation are authenticated and attributed.
  - Cross-site and cross-origin cookie use is refused.
  - Scripts keep working with the bearer token.
- **Negative**
  - A new required environment variable.
  - Individual sessions cannot be revoked server-side (sign-out clears the cookie; rotating the
    token revokes everything).
  - The throttle is in-memory and per process.
- **Data:** historical audit rows keep `local-user` as the actor; new rows use `owner`.
- **Follow-up:** multi-user accounts and roles when the product needs them; CSRF tokens if the
  office is ever served cross-site.
