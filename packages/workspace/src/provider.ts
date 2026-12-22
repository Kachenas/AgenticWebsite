import type {
  CommandResult,
  WorkspaceResourceLimits,
  WorkspaceRuntimeState,
} from "@atlas/contracts";

/**
 * Workspace provider interface (ARCHITECTURE.md §11.1). The local Docker implementation is the
 * first; VM-backed or remote providers implement the same contract later (Phase 12).
 *
 * `execute` is a trusted, low-level primitive used by the broker itself (file helpers, git).
 * Agent-requested commands must go through `WorkspaceSession.runAgentCommand`, which applies
 * the command policy first.
 */
export interface WorkspaceProvider {
  readonly name: string;
  /** Path the workspace directory is mounted at inside the execution environment. */
  readonly containerRoot: string;
  /** Create (or recreate) the execution environment for a workspace. Idempotent. */
  create(input: CreateWorkspaceInput): Promise<ProvisionedWorkspace>;
  execute(workspaceId: string, input: CommandInput): Promise<CommandResult>;
  getStatus(workspaceId: string, options?: { measureDisk?: boolean }): Promise<RuntimeStatus>;
  /**
   * Start a long-running process (e.g. a preview server) detached in its own session. Its pid is
   * written to `pidFile` and its output to `logFile` (both inside the environment's /tmp).
   */
  startBackground(workspaceId: string, input: BackgroundInput): Promise<void>;
  /** Kill every process started by commands, keeping the environment itself. */
  killProcesses(workspaceId: string): Promise<void>;
  /** Remove the execution environment. Workspace files are kept. Idempotent. */
  destroy(workspaceId: string): Promise<void>;
  /**
   * Delete a workspace's files (irreversible). The environment must already be removed. Returns
   * false when there was nothing to delete. Callers gate this behind owner approval (Phase 11).
   */
  purgeFiles(workspaceId: string): Promise<boolean>;
  /** Workspace ids of every environment this provider manages, for reconciliation. */
  listManaged(): Promise<string[]>;
}

export interface CreateWorkspaceInput {
  workspaceId: string;
  projectId: string;
  limits: WorkspaceResourceLimits;
}

export interface ProvisionedWorkspace {
  workspaceId: string;
  /** Provider-specific handle, e.g. the container name. */
  externalId: string;
  image: string;
}

export interface CommandInput {
  /** Executable and arguments. Never interpreted by a shell. */
  argv: readonly string[];
  /** Absolute working directory inside the environment; must be within `containerRoot`. */
  cwd?: string;
  stdin?: string | Uint8Array;
  timeoutMs: number;
  /** Bytes kept per stream; the rest is discarded and flagged as truncated. */
  maxOutputBytes: number;
  signal?: AbortSignal;
}

export interface BackgroundInput {
  argv: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string>>;
  pidFile: string;
  logFile: string;
}

export interface RuntimeStatus {
  state: WorkspaceRuntimeState;
  /** Null when not measured or the environment is not running. */
  diskUsageBytes: number | null;
}

export type WorkspaceErrorCode =
  "invalid_input" | "workspace_unavailable" | "provider_error" | "timeout" | "cancelled";

/** Provider failure with a safe message (no host paths or command output). */
export class WorkspaceError extends Error {
  override readonly name = "WorkspaceError";
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
  ) {
    super(message);
  }
}
