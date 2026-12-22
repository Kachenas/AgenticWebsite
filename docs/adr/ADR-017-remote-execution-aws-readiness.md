# ADR-017: Remote execution and AWS readiness

- **Status:** Proposed
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approval pending)

## Context

Phase 12 prepares Atlas to run selected services in AWS without rewriting the core
(IMPLEMENTATION_PLAN.md Phase 12). The acceptance criteria:

- the office and API can be hosted independently from workers;
- remote workers can register and process authorized jobs;
- workspace isolation and egress policies are enforced;
- artifacts persist in cloud storage;
- local development remains supported.

Until now everything ran in one process (ADR-007). Developer runs, QA runs, and delivery builds
were started in-process, and workspaces were Docker containers on the same machine. The API
needs Docker to run workspaces, which Fargate cannot provide. No AWS resources may be created
without the owner's approval, and no live model calls are made before all phases are done.

## Decision

1. **Two execution modes.**
   - `EXECUTION_MODE=inline` (the default, unchanged): agent work runs in the API process.
     Local development needs nothing new.
   - `EXECUTION_MODE=queue`: the API persists the run (or delivery) exactly as before and
     queues a job. The job carries references only: `{kind, id, correlationId}`. Workers execute
     it.
   - The services take an optional `ExecutionDispatcher`. The run lifecycle, authorization,
     budgets, and audits stay in the same code paths for both modes. A shared
     `buildExecutionStack` and `createExecutionRuntime` wire both processes identically, and a
     shared settings schema (`executionEnvShape`) gives them the same defaults.
2. **BullMQ queues on Redis** (`@atlas/queue`). BullMQ and Redis are in the approved stack
   (ADR-001).
   - There is one queue per job kind (`developer_run`, `qa_run`, `delivery_build`), so a worker
     consumes only what it can run.
   - Delivery is at least once. The job id is derived from the run id, which de-duplicates
     dispatches. Workers claim work with a compare-and-swap on persisted state (a queued run, or
     a delivery's owner), so a re-delivered job is a no-op.
   - Retries cover a crash before the claim. Claimed work is never re-executed: it is failed as
     interrupted and retried by a person, as in ADR-014.
3. **Workers** (`services/worker`).
   - **Registration and heartbeat.** A worker registers in the `workers` table (name, host,
     version, capabilities) and beats. Its component heartbeats make it live for the API's run
     monitor.
   - **Authorized jobs.** The owner can disable a worker (`PUT /workers/:id/status`, owner-only,
     audited). Before every job, a worker reads its own status and defers the job when it is not
     active, even if the queue already delivered it. Jobs grant nothing: the worker executes only
     what persisted state allows.
   - **Cancellation and shutdown.** A cancel from the API sets `agent_runs.cancel_requested_at`,
     and the worker polls for it. On SIGTERM the worker drains: running work is recorded as
     interrupted, then the worker marks itself stopped.
   - **Loop decisions stay in the API.** Workers never advance QA loops. The API advances them
     from persisted state on an interval.
   - **Cleanup after a dead worker.** The run monitor fails runs of dead workers, blocks their
     tasks, and fails their deliveries. Queued runs wait for a worker; they are not orphaned when
     the API restarts.
4. **Remote workspaces.** `WorkspaceHost` serves the `WorkspaceProvider` contract over HTTP from
   the machine that has Docker (a worker), and `RemoteWorkspaceProvider` is its client. The API
   in the cloud uses the client for scaffolds, workspace details, cleanup, and reconciliation.
   - Requests are signed with HMAC-SHA256 over method, path, timestamp, nonce, and body hash.
     Unsigned, stale (more than 60 s), tampered, and replayed requests are refused.
   - A cancelled command is stopped on the host before the client returns, matching the local
     provider.
   - One contract test suite runs against both providers on real Docker.
   - The signature authenticates but does not encrypt. Deploy the host on a private network
     reachable only by the API, or behind TLS.
5. **S3 artifact storage** (`S3ObjectStorage`) implements the storage contract:
   - writes never overwrite (`If-None-Match: *`);
   - objects carry a SHA-256 checksum and SSE-KMS (or SSE-S3) encryption;
   - prefixes and buckets are enforced on read;
   - credentials come from the AWS default chain (task roles), never from configuration;
   - tests run against an S3-compatible server in Docker (pinned by digest), not AWS.
6. **Secrets.**
   - Every secret can be supplied as a file (`NAME_FILE`), as Docker and ECS mount them.
   - Managed database and cache passwords (`DATABASE_PASSWORD`, `REDIS_PASSWORD`, from RDS and
     ElastiCache secrets) are placed into the connection URLs at startup, so URLs carry no
     credentials.
   - In AWS, ECS injects these values from Secrets Manager. Terraform generates the access token,
     the workspace-host secret, and the Redis token. The model provider key is set by an operator
     and is never in Terraform state.
7. **Containers** (`infrastructure/docker`).
   - One multi-stage build produces `api` and `worker` images. They run as non-root (except the
     worker in AWS, below), carry the RDS CA bundle, and contain no secrets. `.dockerignore`
     excludes `.env`, storage, and backups.
   - The office ships as static files (S3 + CloudFront, or nginx locally) served on the same
     origin as the API, so cookies stay `SameSite=Strict`.
   - `compose.stack.yaml` runs the whole split locally.
8. **Workspace hosts.**
   - Workspaces need Docker, so in AWS they run on **dedicated EC2 hosts** in an ECS EC2 capacity
     provider, never on Fargate. The worker container uses the host's Docker socket (root
     equivalent), which is why hosts are single-purpose.
   - Workspace containers keep the ADR-009 isolation (no network). On Linux, the worker hands
     workspace and artifact directories to the container users. Docker Desktop had hidden this
     requirement.
   - Workspace and browser images are built in CI and pulled from ECR, never built on hosts.
   - There is one workspace host: a project's workspace lives where it was created. Several
     hosts need workspace-to-host routing (future work).
9. **Controlled egress** (Terraform).
   - Workers sit in a subnet whose only route out is AWS Network Firewall with a TLS SNI and HTTP
     host allowlist (default: `api.anthropic.com`), plus VPC endpoints for AWS services.
   - Everything else is dropped and logged. Data stores have no route out.
   - Instance metadata needs IMDSv2 with hop limit 1, so containers cannot read instance
     credentials.
10. **Infrastructure as code and delivery.**
    - `infrastructure/terraform` defines the network, KMS, RDS (TLS, managed password,
      Multi-AZ in production), ElastiCache (TLS and auth), S3, Secrets Manager, ECR (immutable,
      scanned), ECS (API on Fargate behind an ALB; workers on EC2), CloudFront, and a GitHub OIDC
      deploy role per environment.
    - Each environment has its own state and variables.
    - Infrastructure is applied by an operator from a reviewed plan. Atlas tooling never applies
      it.
    - CI (`.github/workflows/ci.yml`) runs only on pull requests and on demand.
    - Deploys (`deploy.yml`) are manual and per GitHub environment, so production can require
      reviewers. A deploy pushes images, registers task definitions, migrates, rolls the
      services, and publishes the office.

## Alternatives considered

- **Workers execute everything locally and the API never touches workspaces.** This would
  remove the remote provider, but scaffolds, workspace details, and purges are API commands.
  Every one of them would have to become a job. The remote provider keeps one contract for
  both.
- **A PostgreSQL-backed queue** (`SELECT … FOR UPDATE SKIP LOCKED`). It is transactional with the
  outbox and needs no Redis. BullMQ was chosen because it is the approved stack and Redis
  already runs. The persisted-state claim means a lost job only delays work (the run waits
  queued), and a duplicate job is harmless.
- **Workspaces on Fargate or in microVMs.** Fargate cannot run Docker. Firecracker or Kata would
  isolate better but are a provider of their own. That is a follow-up behind the same
  `WorkspaceProvider` interface.
- **A NAT gateway without filtering for workers.** Simpler and cheaper, but anything a worker
  process runs could reach the internet. A forward proxy (Squid) was the other option; Network
  Firewall is managed and logged.
- **Deploying infrastructure from CI.** That needs broad credentials in CI. Deploys only roll
  images; infrastructure changes are reviewed and applied by a person.

## Consequences

- **New packages and services:** `@atlas/queue` (BullMQ 6) and `services/worker`. `@atlas/storage`
  depends on `@aws-sdk/client-s3`. Provider factories moved to `@atlas/agents`.
- **Migration 0010:** the `workers` table and `agent_runs.cancel_requested_at`.
- **API:** `GET /workers` (with queue counts) and `PUT /workers/:id/status`.
- **New settings:**
  - shared: `EXECUTION_MODE`, `STORAGE_DRIVER`, `S3_*`, `WORKSPACE_PROVIDER`,
    `WORKSPACE_HOST_URL`, `WORKSPACE_HOST_SECRET`, `*_FILE`, `DATABASE_PASSWORD`,
    `REDIS_PASSWORD`;
  - API: `QA_LOOP_WATCH_INTERVAL_MS`;
  - worker: `WORKER_NAME`, `WORKER_CAPABILITIES`, `WORKER_CONCURRENCY`, `WORKSPACE_HOST_PORT`,
    `WORKSPACE_HOST_BIND`.
- **Images:** workspace and QA browser images given as registry references are pulled, never
  rebuilt.
- **Nothing was deployed.** Terraform was formatted and validated locally only. The AWS stack
  has never been applied, so its first apply must be reviewed and smoke-tested by an operator.
- **Follow-ups:**
  - routing workspaces across several hosts;
  - TLS on the workspace-host endpoint (a private CA);
  - VM-backed workspace isolation;
  - WAF in front of CloudFront;
  - per-environment cost budgets and alarms;
  - continuous archiving for RDS (point-in-time recovery is available but not configured
    beyond backups).
