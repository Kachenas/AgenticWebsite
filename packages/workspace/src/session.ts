import path from "node:path";

import type { CommandResult } from "@atlas/contracts";
import { z } from "zod";

import { WorkspacePathError, normaliseRelativePath, resolveInRoot } from "./paths.js";
import { evaluateCommand, type PolicyDecision } from "./policy.js";
import { WorkspaceError, type WorkspaceProvider } from "./provider.js";

/**
 * Broker operations on one workspace (ARCHITECTURE.md §4.6). Everything, including git and file
 * access, runs inside the workspace container: a hostile repository can execute code through
 * git hooks/config or redirect paths through symlinks, so the host never touches its files.
 */

export const REPO_DIR = "/workspace/repo";
export const WORKTREES_DIR = "/workspace/worktrees";
const FSOPS = "/opt/atlas/fsops.mjs";
const GIT_TIMEOUT_MS = 60_000;
const INTERNAL_OUTPUT_BYTES = 1024 * 1024;

export type OperationErrorCode =
  | "invalid_path"
  | "outside_workspace"
  | "not_found"
  | "too_large"
  | "limit_exceeded"
  | "tool_error";

export class WorkspaceOperationError extends Error {
  override readonly name = "WorkspaceOperationError";
  constructor(
    readonly code: OperationErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface SessionLimits {
  maxCommandSeconds: number;
  maxOutputBytes: number;
  diskLimitMb: number;
  maxReadBytes: number;
  maxWriteBytes: number;
}

export const DEFAULT_MAX_READ_BYTES = 256 * 1024;
export const DEFAULT_MAX_WRITE_BYTES = 1024 * 1024;

const fsErrorSchema = z.object({ ok: z.literal(false), code: z.string(), message: z.string() });
const readResultSchema = z.object({
  ok: z.literal(true),
  sizeBytes: z.number(),
  truncated: z.boolean(),
  binary: z.boolean(),
  content: z.string(),
});
const writeResultSchema = z.object({
  ok: z.literal(true),
  sizeBytes: z.number(),
  created: z.boolean(),
});
const listResultSchema = z.object({
  ok: z.literal(true),
  truncated: z.boolean(),
  entries: z.array(
    z.object({
      path: z.string(),
      type: z.enum(["file", "directory", "symlink"]),
      sizeBytes: z.number().optional(),
      skipped: z.boolean().optional(),
    }),
  ),
});

export type ReadFileResult = Omit<z.infer<typeof readResultSchema>, "ok">;
export type WriteFileResult = Omit<z.infer<typeof writeResultSchema>, "ok">;
export type ListFilesResult = Omit<z.infer<typeof listResultSchema>, "ok">;

export type AgentCommandOutcome =
  | { decision: Exclude<PolicyDecision, { decision: "allow" }> }
  | { decision: { decision: "allow" }; result: CommandResult };

function mapFsError(code: string, message: string): WorkspaceOperationError {
  switch (code) {
    case "invalid_path":
    case "not_a_file":
    case "not_a_directory":
    case "symlink_target":
      return new WorkspaceOperationError("invalid_path", message);
    case "outside_workspace":
      return new WorkspaceOperationError("outside_workspace", message);
    case "not_found":
      return new WorkspaceOperationError("not_found", message);
    case "too_large":
      return new WorkspaceOperationError("too_large", message);
    default:
      return new WorkspaceOperationError("tool_error", "File operation failed");
  }
}

function toOperationError(error: unknown): never {
  if (error instanceof WorkspacePathError)
    throw new WorkspaceOperationError(error.code, error.message);
  throw error;
}

export class WorkspaceSession {
  constructor(
    private readonly provider: WorkspaceProvider,
    readonly workspaceId: string,
    /** Absolute container path all relative paths are resolved against (a task worktree). */
    readonly root: string,
    private readonly limits: SessionLimits,
  ) {
    if (!root.startsWith(`${provider.containerRoot}/`)) {
      throw new WorkspaceError("invalid_input", "Session root must be inside the workspace");
    }
  }

  async listFiles(
    relative = ".",
    options: { maxEntries?: number; maxDepth?: number } = {},
  ): Promise<ListFilesResult> {
    const rel = this.relative(relative, true);
    const result = await this.fsop("list", {
      path: rel,
      maxEntries: Math.min(options.maxEntries ?? 500, 2_000),
      maxDepth: Math.min(options.maxDepth ?? 4, 12),
    });
    const { ok: _ok, ...rest } = listResultSchema.parse(result);
    return rest;
  }

  async readFile(relative: string): Promise<ReadFileResult> {
    const result = await this.fsop("read", {
      path: this.relative(relative),
      maxBytes: this.limits.maxReadBytes,
    });
    const { ok: _ok, ...rest } = readResultSchema.parse(result);
    return rest;
  }

  async writeFile(relative: string, content: string): Promise<WriteFileResult> {
    const rel = this.relative(relative);
    if (Buffer.byteLength(content) > this.limits.maxWriteBytes) {
      throw new WorkspaceOperationError(
        "too_large",
        `Content exceeds ${String(this.limits.maxWriteBytes)} bytes`,
      );
    }
    await this.checkDisk();
    const result = await this.fsop(
      "write",
      { path: rel, maxBytes: this.limits.maxWriteBytes },
      content,
    );
    const { ok: _ok, ...rest } = writeResultSchema.parse(result);
    return rest;
  }

  /** Apply a unified diff with `git apply` (which refuses paths outside the worktree). */
  async applyPatch(patch: string): Promise<{ applied: boolean; message: string }> {
    if (Buffer.byteLength(patch) > this.limits.maxWriteBytes) {
      throw new WorkspaceOperationError(
        "too_large",
        `Patch exceeds ${String(this.limits.maxWriteBytes)} bytes`,
      );
    }
    if (/^(?:\+\+\+|---) (?:[ab]\/)?(?:.*\/)?\.git\//m.test(patch)) {
      throw new WorkspaceOperationError("invalid_path", "Patches may not modify .git");
    }
    await this.checkDisk();
    const result = await this.provider.execute(this.workspaceId, {
      argv: ["git", "apply", "--whitespace=nowarn", "--recount", "-"],
      cwd: this.root,
      stdin: patch,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: this.limits.maxOutputBytes,
    });
    const message = (result.stderr || result.stdout).trim().slice(0, 4_000);
    return { applied: result.exitCode === 0, message: message || "Patch applied" };
  }

  /** Run an agent-requested command after the command policy allows it. */
  async runAgentCommand(
    argv: readonly string[],
    options: { cwd?: string; timeoutSeconds?: number; signal?: AbortSignal } = {},
  ): Promise<AgentCommandOutcome> {
    const decision = evaluateCommand(argv);
    if (decision.decision !== "allow") return { decision };
    const cwd = options.cwd === undefined ? this.root : this.absolute(options.cwd, true);
    await this.checkDisk();
    const seconds = Math.min(
      options.timeoutSeconds ?? this.limits.maxCommandSeconds,
      this.limits.maxCommandSeconds,
    );
    const result = await this.provider.execute(this.workspaceId, {
      argv,
      cwd,
      timeoutMs: seconds * 1000,
      maxOutputBytes: this.limits.maxOutputBytes,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { decision, result };
  }

  async gitStatus(): Promise<CommandResult> {
    return this.git(["status", "--porcelain=v1", "--branch"]);
  }

  async gitDiff(options: { base?: string; stat?: boolean } = {}): Promise<CommandResult> {
    const args = [
      "diff",
      ...(options.stat ? ["--stat"] : []),
      ...(options.base ? [options.base] : []),
    ];
    return this.git(args);
  }

  /** Workspace disk usage against the soft quota; throws `limit_exceeded` when over. */
  async checkDisk(): Promise<void> {
    const status = await this.provider.getStatus(this.workspaceId, { measureDisk: true });
    if (status.state !== "running") {
      throw new WorkspaceError("workspace_unavailable", "The workspace container is not running");
    }
    if (
      status.diskUsageBytes !== null &&
      status.diskUsageBytes > this.limits.diskLimitMb * 1024 * 1024
    ) {
      throw new WorkspaceOperationError(
        "limit_exceeded",
        `Workspace disk usage exceeds ${String(this.limits.diskLimitMb)} MB`,
      );
    }
  }

  private git(args: readonly string[]): Promise<CommandResult> {
    return this.provider.execute(this.workspaceId, {
      argv: ["git", ...args],
      cwd: this.root,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: this.limits.maxOutputBytes,
    });
  }

  private relative(input: string, allowRoot = false): string {
    try {
      return normaliseRelativePath(input, { allowRoot });
    } catch (error) {
      return toOperationError(error);
    }
  }

  private absolute(input: string, allowRoot = false): string {
    try {
      return resolveInRoot(this.root, normaliseRelativePath(input, { allowRoot }));
    } catch (error) {
      return toOperationError(error);
    }
  }

  private async fsop(
    op: "read" | "write" | "list",
    args: Record<string, unknown>,
    stdin?: string,
  ): Promise<unknown> {
    const result = await this.provider.execute(this.workspaceId, {
      argv: ["node", FSOPS, op, JSON.stringify({ root: this.root, ...args })],
      cwd: this.provider.containerRoot,
      ...(stdin === undefined ? {} : { stdin }),
      timeoutMs: 30_000,
      maxOutputBytes: this.limits.maxReadBytes * 2 + 64 * 1024,
    });
    if (result.exitCode !== 0 || result.stdoutTruncated) {
      throw new WorkspaceOperationError("tool_error", "File operation failed");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new WorkspaceOperationError("tool_error", "File operation returned invalid output");
    }
    const failure = fsErrorSchema.safeParse(parsed);
    if (failure.success) throw mapFsError(failure.data.code, failure.data.message);
    return parsed;
  }
}

// ------------------------------------------------------------------ repository & worktrees

/** Branch for a task, e.g. `atlas/task-t3`. Keys are reduced to a safe slug. */
export function taskBranchName(taskKey: string): string {
  const slug = taskKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (slug.length === 0)
    throw new WorkspaceError("invalid_input", "Task key produces an empty branch name");
  return `atlas/task-${slug}`;
}

export function worktreePathFor(branch: string): string {
  const leaf = branch.replace(/^atlas\//, "");
  if (!/^[a-z0-9-]+$/.test(leaf)) throw new WorkspaceError("invalid_input", "Invalid branch name");
  return path.posix.join(WORKTREES_DIR, leaf);
}

async function internalGit(
  provider: WorkspaceProvider,
  workspaceId: string,
  args: readonly string[],
): Promise<CommandResult> {
  return provider.execute(workspaceId, {
    argv: ["git", ...args],
    cwd: provider.containerRoot,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputBytes: INTERNAL_OUTPUT_BYTES,
  });
}

async function mustGit(
  provider: WorkspaceProvider,
  workspaceId: string,
  args: readonly string[],
): Promise<string> {
  const result = await internalGit(provider, workspaceId, args);
  if (result.exitCode !== 0) {
    // stderr comes from the sandbox (no host secrets); keep a short excerpt for diagnosis.
    const sub = args.find((a) => !a.startsWith("-") && !a.startsWith("/")) ?? "";
    const detail = result.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 300);
    throw new WorkspaceError(
      "provider_error",
      `git ${sub} failed (exit ${String(result.exitCode)})${detail ? `: ${detail}` : ""}`,
    );
  }
  return result.stdout.trim();
}

/** Initialise the project repository with an empty root commit if it does not exist. */
export async function ensureRepository(
  provider: WorkspaceProvider,
  workspaceId: string,
): Promise<string> {
  const head = await internalGit(provider, workspaceId, [
    "-C",
    REPO_DIR,
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  if (head.exitCode === 0) return head.stdout.trim();
  await mustGit(provider, workspaceId, ["init", "--quiet", REPO_DIR]);
  await mustGit(provider, workspaceId, [
    "-C",
    REPO_DIR,
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "atlas: initialize workspace",
  ]);
  return mustGit(provider, workspaceId, ["-C", REPO_DIR, "rev-parse", "HEAD"]);
}

export interface TaskWorktree {
  root: string;
  branch: string;
  baseCommit: string;
  created: boolean;
}

/**
 * Ensure a worktree for `branch` exists (idempotent). An existing worktree, including any
 * uncommitted changes from an interrupted run, is reused as-is.
 */
export async function ensureTaskWorktree(
  provider: WorkspaceProvider,
  workspaceId: string,
  branch: string,
): Promise<TaskWorktree> {
  const root = worktreePathFor(branch);
  await ensureRepository(provider, workspaceId);
  const current = await internalGit(provider, workspaceId, [
    "-C",
    root,
    "rev-parse",
    "--abbrev-ref",
    "HEAD",
  ]);
  let created = false;
  if (current.exitCode !== 0 || current.stdout.trim() !== branch) {
    await mustGit(provider, workspaceId, ["-C", REPO_DIR, "worktree", "prune"]);
    const exists = await internalGit(provider, workspaceId, [
      "-C",
      REPO_DIR,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    const args =
      exists.exitCode === 0
        ? ["-C", REPO_DIR, "worktree", "add", "--quiet", root, branch]
        : ["-C", REPO_DIR, "worktree", "add", "--quiet", "-b", branch, root, "main"];
    await mustGit(provider, workspaceId, args);
    created = true;
  }
  const baseCommit = await mustGit(provider, workspaceId, [
    "-C",
    REPO_DIR,
    "merge-base",
    "main",
    branch,
  ]);
  return { root, branch, baseCommit, created };
}

export interface CommitResult {
  /** New commit, or null when there was nothing to commit. */
  commit: string | null;
  head: string;
  /** Files changed on the branch since `baseCommit`. */
  changedFiles: string[];
}

/** Stage everything in a worktree and commit it (hooks disabled). */
export async function commitWorktree(
  provider: WorkspaceProvider,
  workspaceId: string,
  worktree: { root: string; baseCommit: string },
  message: string,
): Promise<CommitResult> {
  await mustGit(provider, workspaceId, ["-C", worktree.root, "add", "--all"]);
  const staged = await internalGit(provider, workspaceId, [
    "-C",
    worktree.root,
    "diff",
    "--cached",
    "--quiet",
  ]);
  let commit: string | null = null;
  if (staged.exitCode === 1) {
    await mustGit(provider, workspaceId, [
      "-C",
      worktree.root,
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      message,
    ]);
    commit = await mustGit(provider, workspaceId, ["-C", worktree.root, "rev-parse", "HEAD"]);
  } else if (staged.exitCode !== 0) {
    // stderr comes from the sandbox (no host secrets); keep a short excerpt for diagnosis.
    const detail = staged.stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300);
    throw new WorkspaceError(
      "provider_error",
      `git diff failed (exit ${String(staged.exitCode)}${staged.timedOut ? ", timed out" : ""})${detail ? `: ${detail}` : ""}`,
    );
  }
  const head = await mustGit(provider, workspaceId, ["-C", worktree.root, "rev-parse", "HEAD"]);
  const names = await mustGit(provider, workspaceId, [
    "-C",
    worktree.root,
    "diff",
    "--name-only",
    worktree.baseCommit,
    "HEAD",
  ]);
  return { commit, head, changedFiles: names.split("\n").filter((n) => n.length > 0) };
}

/** Uncommitted changes in a worktree (for reporting an interrupted run's state). */
export async function worktreeStatus(
  provider: WorkspaceProvider,
  workspaceId: string,
  root: string,
): Promise<string[]> {
  const result = await internalGit(provider, workspaceId, ["-C", root, "status", "--porcelain=v1"]);
  if (result.exitCode !== 0) return [];
  return result.stdout.split("\n").filter((line) => line.length > 0);
}
