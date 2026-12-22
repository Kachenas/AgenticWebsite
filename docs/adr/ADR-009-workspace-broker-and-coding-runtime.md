# ADR-009: Workspace broker, local Docker isolation, and the coding runtime

- **Status:** Proposed — awaiting project owner approval
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approval)

## Context

Phase 5 lets a developer agent implement a bounded task in an isolated local workspace
(IMPLEMENTATION_PLAN.md Phase 5). The source-of-truth documents require:

- a `WorkspaceProvider` interface with a local Docker implementation first (ARCHITECTURE.md §11.1);
- the isolation baseline of ARCHITECTURE.md §11.2 and PROJECT.md §9;
- tool authorization enforced on the server, not by prompts (ARCHITECTURE.md §11.3);
- an adapter-based coding runtime, with the Claude Agent SDK as the first intended integration
  (PROJECT.md §2);
- a security gate: no unrestricted network, no provider credentials in project commands, and
  container isolation validated before untrusted code runs.

The documents don't settle several questions:

- where git runs;
- how cancellation works inside a container;
- what the command policy is;
- how the Agent SDK, whose built-in tools act on the host, is kept away from the host;
- what happens to work when a run is interrupted.

## Decision

1. **Packages.** The work is split across four packages:
   - `@atlas/workspace`: the provider interface, the command policy, path validation, the Docker
     provider, and workspace sessions.
   - `@atlas/tools`: tool specifications, authorization, and the audit trail.
   - `@atlas/agent-runtime`: the `CodingRuntime` interface, with a fake runtime and a Claude Agent
     SDK runtime.
   - `@atlas/orchestrator`: `WorkspaceService` and `DeveloperExecutionService`.

   Runs execute in the API process, as ADR-006 does for planning. A separate worker arrives with
   BullMQ.

2. **One workspace per project, and one worktree per task.**
   - The `workspaces` table keeps at most one live row per project (partial unique index).
   - Files live on the host under `WORKSPACE_ROOT/<workspace-id>/`, created owner-only (`0700`)
     and never a symlink. Inside the container they appear at `/workspace`.
   - `/workspace/repo` holds the main checkout. Each task works on branch `atlas/task-<key>` in
     `/workspace/worktrees/task-<key>`.
   - Containers are disposable and files persist. Destroying a workspace removes the container
     and keeps the files. Deleting the files is a destructive operation that needs approval, and
     it is not offered.
3. **Container hardening, applied in `docker run` and checked in unit and integration tests:**
   - a non-root user (`10001`);
   - `--network none`;
   - `--cap-drop ALL`;
   - `no-new-privileges`;
   - a read-only root filesystem, with a size-limited `/tmp` tmpfs;
   - CPU, memory (with no swap), pids and nofile limits;
   - no restart policy.

   The only mount is the workspace bind mount. The Docker socket, home directory, SSH keys,
   cloud credentials and Atlas secrets are never mounted, and no host environment is passed in.
   The image tag is a hash of the build context, so a changed Dockerfile or helper always builds
   a new image.

4. **The broker never touches workspace files on the host.**
   - Git, file reads and writes, and listings all run inside the container, because a hostile
     repository can run code through git hooks or config.
   - File operations go through `fsops.mjs`, which resolves `realpath`. Symlinks therefore cannot
     redirect a read or write outside the task root, and `.git` is never readable or writable.
5. **Commands.**
   - A command is an argv array run with `docker exec`, never through a shell.
   - Each command is wrapped in an in-container `timeout -s KILL`, with a host-side backstop.
   - Output is bounded per stream and flagged when truncated.
   - The disk quota is checked before writes and commands.
   - Cancellation kills every process except PID 1 and the keep-alive, using `killall.mjs`.
     `kill -9 -1` would also kill the keep-alive, which stops the container. If the reaper
     cannot start, the container is restarted instead.
6. **The command policy is `workspace-commands.v1`.**
   - Allowed: an allowlist of executables. Package managers may only run scripts and inspect.
     `git` may run local, non-destructive subcommands.
   - Needs approval: dependency installation and git merge or rebase.
   - Denied: shells, paths used as executables, `npx`/`exec`/`dlx`, git global options, push,
     remote, config and worktree, `find -exec`, and any mutation of `.git` or of paths outside
     the workspace.

   The policy is **not** the isolation boundary. Allowed programs such as `node` or `npm run`
   can start other processes. Containment comes from the container itself: no network, no
   credentials, non-root, and resource limits. The policy keeps actions that need approval
   explicit and audited.

7. **Tool authorization (`ToolExecutor`).** Every call is checked against persisted state:
   - the tool is known, in the agent's allowlist, and implemented;
   - source-modifying tools require `canModifySource`;
   - the run is `working` on this task, for this agent and project;
   - the task is `in_progress` and assigned to this agent;
   - the workspace is `ready` and belongs to the project;
   - the run's `maxToolCalls` is not exhausted.

   Every call, allowed or denied, is written to `tool_calls` with a summary that is bounded and
   redacted, never full contents. The executor fails closed: a call that cannot be recorded is
   not reported as a success.

8. **Coding runtime.** `CodingRuntime.run()` receives only Atlas tools. The Claude Agent SDK
   adapter is configured so that the SDK can reach the workspace only through Atlas's tools,
   which are authorized and audited:
   - all built-in tools are disabled (`tools: []`);
   - the Atlas tools are exposed through an in-process MCP server, with `strictMcpConfig`;
   - `permissionMode: "dontAsk"` and a `canUseTool` deny-list are both set;
   - `settingSources: []`, so no user or project settings, hooks or CLAUDE.md files are loaded;
   - `persistSession: false`;
   - the run starts in an empty scratch `cwd`;
   - the subprocess environment is limited to credential and proxy variables.

   Provider credentials stay in the host process. The SDK is loaded lazily, and
   `CODING_RUNTIME` defaults to `fake`: a paid, autonomous runtime is an explicit opt-in. The SDK
   version is pinned (`~0.3.353`) so that it satisfies pnpm's minimum release age; no
   release-age exclusions were added.

9. **Developer lifecycle.**
   - Start: `POST /tasks/:taskId/execute` accepts only a `ready` task owned by the Developer,
     within budget. One developer run per project at a time is enforced by the existing unique
     index. The task moves `ready → in_progress`, and the run moves `queued → starting → working`
     once its workspace and worktree exist.
   - Completion: Atlas commits the branch with hooks disabled. It stores an
     `implementation_report` document that compares the agent's claimed changed files with what
     git reports. The task moves to `in_review`, never to `completed`, because agent claims are
     not evidence (ADR-008 §4).
   - Cancellation, failure and shutdown: the run is recorded, the task is `blocked` with a
     reason that counts the uncommitted changes kept, and the worktree is left as it is. A retry
     (`blocked → ready`, then execute) reuses the same worktree.
   - Restart: interrupted runs are failed by `failInterruptedRuns`, orphaned `in_progress` tasks
     are blocked, and `ready` workspaces whose container is gone are marked `stopped` and
     recreated on next use.
10. **Data.** Migration `0004_workspaces_tool_calls` adds:
    - `workspaces` and `tool_calls`;
    - the developer run outcomes `implemented`, `needs_review` and `blocked`;
    - the document type `implementation_report`.

    Developer runs persist a `developer_task` input of references only. `AgentRun` DTOs gain
    `taskId` and accept either input shape.

## Alternatives considered

- **Running git and file I/O on the host** — faster, but a hostile repository could run code on
  the host through hooks or `core.fsmonitor`, and symlinks could escape the workspace.
- **Running the Claude Agent SDK inside the container** — that needs provider credentials inside
  the sandbox, against PROJECT.md §9. Keeping the SDK on the host with its built-in tools off
  keeps the credentials out.
- **Using the Messages API with our own tool loop** — feasible with the existing
  `AnthropicProvider`, but PROJECT.md §2 names the Agent SDK as the first integration. The
  `CodingRuntime` interface keeps this open.
- **dockerode (the Docker API over the socket)** — it adds a dependency without adding
  isolation. The CLI with argument arrays is sufficient and easy to audit.
- **Shell commands with a denylist** — shells make policy bypass trivial. argv-only commands are
  explicit, and they don't pretend to be a sandbox.

## Consequences

- **Positive**
  - The isolation baseline is checked by real-Docker tests: non-root, read-only root filesystem,
    no network, no socket, no host environment, limits, symlink and traversal refusal, timeouts
    and cancellation.
  - Every tool call is auditable.
  - Interrupted work is recoverable.
  - The provider and runtime are replaceable.
- **Negative**
  - Docker is not a hostile-code boundary (PROJECT.md §9). VM-backed sandboxing is still
    required before running untrusted third-party repositories at scale.
  - The disk quota is a soft check: bind mounts on Docker Desktop cannot be hard-limited.
  - Dependency installation is impossible until an approval flow and a controlled egress proxy
    exist.
  - The SDK adds about 340 MB (a platform binary) to `node_modules`.
- **Not yet verified**
  - The Claude Agent SDK adapter has unit tests against an injected SDK only. A live run is
    deferred until all phases are complete, at the project owner's request.
  - On Linux hosts, uid `10001` may not be able to write bind mounts owned by the host user.
    The provider accepts a `user` option, but it is not yet exposed in the environment.
- **Follow-up**
  - An approval flow for `requires_approval` commands, with an egress allowlisting proxy.
  - `workspace.create_branch` and `approval.request` tools.
  - QA browser tools (Phase 6).
  - Moving execution to a BullMQ worker.
  - Recording workspace CPU, memory and disk metrics (Phase 9).
  - A `WORKSPACE_USER` setting for Linux.
