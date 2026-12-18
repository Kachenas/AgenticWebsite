# ADR-003: Local PostgreSQL host port 5442

- **Status:** Accepted
- **Date:** 2026-12-18
- **Deciders:** Project owner

## Context

ARCHITECTURE.md §14 and IMPLEMENTATION_PLAN.md §4 suggested PostgreSQL on host port 5432. On the
target development machine, 5432 is already bound by an unrelated project's container, and
5433–5440 are also used by other local Postgres instances. Phase 1 would fail to start, or worse,
connect Atlas to the wrong database.

## Decision

Atlas's Docker Compose PostgreSQL service publishes container port `5432` on host port
**`127.0.0.1:5442`**. The default `DATABASE_URL` is
`postgresql://atlas:change-me@127.0.0.1:5442/atlas`. Inside the Compose network the service
still listens on 5432. Redis remains on `127.0.0.1:6379`.

## Alternatives considered

- **Keep 5432 and stop other containers when working on Atlas** — fragile; easy to connect to the
  wrong database.
- **Leave the host port entirely to each developer's `.env`** — Compose should still read it from
  the environment, but a known non-conflicting default is less error-prone.

## Consequences

- `.env.example`, README.md, ARCHITECTURE.md §14 and IMPLEMENTATION_PLAN.md §4 reference 5442.
- Phase 1 Compose should take the host port from an environment variable that defaults to 5442,
  so it can be overridden without editing the file.
- The binding stays on loopback only, as ARCHITECTURE.md §14 requires.
