import path from "node:path";

/**
 * Command policy for agent-requested commands (ADR-009, ARCHITECTURE.md §11.3).
 *
 * Commands are argv arrays; no shell ever interprets them. The policy decides which executables
 * may run and blocks actions that need human approval (dependency installation, merges) or that
 * are never allowed in a workspace (pushing, remotes, git configuration, shells).
 *
 * The policy is NOT the isolation boundary. An allowed program such as `node` or `npm run` can
 * still start arbitrary processes inside the container. Containment comes from the container
 * itself: no network, no credentials, non-root, read-only root filesystem, resource limits.
 * The policy keeps approval-gated actions explicit and auditable.
 */

export const COMMAND_POLICY_ID = "workspace-commands.v1";

export const MAX_ARGS = 64;
export const MAX_ARG_LENGTH = 4_096;
export const MAX_ARGV_BYTES = 32 * 1024;

export type ApprovalAction = "dependency_install" | "git_merge";

export type PolicyDecision =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "requires_approval"; action: ApprovalAction; reason: string };

const ALLOW: PolicyDecision = { decision: "allow" };
const deny = (reason: string): PolicyDecision => ({ decision: "deny", reason });

/** Read-only inspection and basic file utilities. */
const SIMPLE_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "find",
  "diff",
  "sort",
  "uniq",
  "cut",
  "tr",
  "basename",
  "dirname",
  "pwd",
  "echo",
  "true",
  "false",
  "stat",
  "du",
  "mkdir",
  "rmdir",
  "rm",
  "mv",
  "cp",
  "touch",
  "node",
]);

/** Commands whose path arguments must not touch `.git` or leave the workspace. */
const FILE_MUTATING = new Set(["rm", "rmdir", "mv", "cp", "touch", "mkdir"]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn"]);
const PACKAGE_ALLOWED = new Set([
  "run",
  "run-script",
  "test",
  "t",
  "tst",
  "start",
  "ls",
  "list",
  "why",
  "explain",
  "help",
]);
const PACKAGE_INSTALL = new Set([
  "install",
  "i",
  "in",
  "add",
  "ci",
  "update",
  "up",
  "upgrade",
  "remove",
  "rm",
  "uninstall",
  "un",
  "unlink",
  "link",
  "ln",
  "dedupe",
  "prune",
  "rebuild",
  "import",
]);

const GIT_ALLOWED = new Set([
  "status",
  "diff",
  "log",
  "show",
  "add",
  "commit",
  "restore",
  "reset",
  "rm",
  "mv",
  "ls-files",
  "rev-parse",
  "branch",
  "switch",
  "checkout",
  "stash",
  "grep",
  "blame",
  "shortlog",
  "describe",
  "apply",
]);
const GIT_APPROVAL = new Set(["merge", "rebase", "cherry-pick", "revert", "pull"]);
const GIT_BRANCH_DESTRUCTIVE = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-f",
  "--force",
]);

/** Paths a command may never target, even inside the container. */
function isProtectedPath(arg: string): boolean {
  const normalised = path.posix.normalize(arg.replaceAll("\\", "/")).replace(/\/+$/, "");
  if (normalised === "" || normalised === "." || normalised === ".." || normalised === "/")
    return true;
  if (normalised.split("/").includes(".git")) return true;
  if (normalised.startsWith("../")) return true;
  if (normalised.startsWith("/") && normalised !== "/tmp" && !normalised.startsWith("/tmp/")) {
    return true;
  }
  return false;
}

function firstNonFlag(args: readonly string[]): { value: string; index: number } | null {
  for (const [index, value] of args.entries()) {
    if (!value.startsWith("-")) return { value, index };
  }
  return null;
}

function evaluatePackageManager(tool: string, args: readonly string[]): PolicyDecision {
  if (args.some((a) => a === "-g" || a === "--global" || a.startsWith("--location"))) {
    return deny(`${tool}: global operations are not allowed in a workspace`);
  }
  if (args.some((a) => a.startsWith("--prefix") || a === "-C" || a.startsWith("--dir"))) {
    return deny(`${tool}: changing the package directory is not allowed`);
  }
  const sub = firstNonFlag(args);
  if (!sub) return deny(`${tool}: a subcommand is required`);
  if (PACKAGE_INSTALL.has(sub.value)) {
    return {
      decision: "requires_approval",
      action: "dependency_install",
      reason: `${tool} ${sub.value} changes dependencies and needs network access; it requires human approval`,
    };
  }
  if (!PACKAGE_ALLOWED.has(sub.value)) {
    return deny(`${tool} ${sub.value} is not an allowed subcommand`);
  }
  return ALLOW;
}

function evaluateGit(args: readonly string[]): PolicyDecision {
  const sub = args[0];
  if (sub === undefined) return deny("git: a subcommand is required");
  if (sub.startsWith("-")) {
    return deny("git: global options (such as -c, -C, --git-dir) are not allowed");
  }
  if (GIT_APPROVAL.has(sub)) {
    return {
      decision: "requires_approval",
      action: "git_merge",
      reason: `git ${sub} integrates other history and requires human approval`,
    };
  }
  if (!GIT_ALLOWED.has(sub)) return deny(`git ${sub} is not allowed in a workspace`);
  const rest = args.slice(1);
  if (sub === "branch" && rest.some((a) => GIT_BRANCH_DESTRUCTIVE.has(a))) {
    return deny("git branch: deleting, renaming, or force-moving branches is not allowed");
  }
  if (
    rest.some(
      (a) =>
        a === "--exec-path" ||
        a.startsWith("--upload-pack") ||
        a.startsWith("--exec=") ||
        a === "-O" ||
        (sub === "grep" && a.startsWith("-O")) ||
        a.startsWith("--open-files-in-pager") ||
        a.startsWith("--ext-diff") ||
        a.startsWith("--textconv"),
    )
  ) {
    return deny(`git ${sub}: executing helper programs is not allowed`);
  }
  // Options that write outside the worktree or take over another task's branch.
  if (rest.some((a) => a === "--output" || a.startsWith("--output="))) {
    return deny(`git ${sub}: writing output files is not allowed; read the output instead`);
  }
  if (sub === "apply" && rest.some((a) => a === "--unsafe-paths" || a.startsWith("--directory"))) {
    return deny("git apply: --directory and --unsafe-paths are not allowed");
  }
  if (rest.some((a) => a === "--ignore-other-worktrees")) {
    return deny(`git ${sub}: branches checked out by other tasks cannot be taken over`);
  }
  return ALLOW;
}

/** Values of `--flag=value` options, which name paths hidden inside a flag. */
function inlineValues(args: readonly string[]): string[] {
  return args
    .filter((a) => a.startsWith("--") && a.includes("="))
    .map((a) => a.slice(a.indexOf("=") + 1));
}

function evaluateSimple(tool: string, args: readonly string[]): PolicyDecision {
  if (
    tool === "find" &&
    args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint.*|fls)$/.test(a))
  ) {
    return deny("find: -exec, -ok, -delete, -fls, and -fprint are not allowed");
  }
  // Read-only utilities that can still write a file.
  if (
    tool === "sort" &&
    args.some((a) => a === "-o" || a.startsWith("-o") || a.startsWith("--output"))
  ) {
    return deny("sort: writing an output file is not allowed; read the output instead");
  }
  if (tool === "uniq" && args.filter((a) => !a.startsWith("-")).length > 1) {
    return deny("uniq: writing an output file is not allowed; read the output instead");
  }
  if (FILE_MUTATING.has(tool)) {
    const targets = [...args.filter((a) => !a.startsWith("-")), ...inlineValues(args)];
    if (targets.length === 0) return deny(`${tool}: a path is required`);
    const bad = targets.find(isProtectedPath);
    if (bad !== undefined) {
      return deny(`${tool}: "${bad}" is outside the task workspace or inside .git`);
    }
  }
  return ALLOW;
}

/** Decide whether an agent may run `argv` in its workspace. */
export function evaluateCommand(argv: readonly string[]): PolicyDecision {
  if (argv.length === 0) return deny("Command is empty");
  if (argv.length > MAX_ARGS)
    return deny(`Commands may have at most ${String(MAX_ARGS)} arguments`);
  let bytes = 0;
  for (const arg of argv) {
    if (arg.includes("\0")) return deny("Arguments must not contain NUL bytes");
    if (arg.length > MAX_ARG_LENGTH)
      return deny(`Arguments are limited to ${String(MAX_ARG_LENGTH)} characters`);
    bytes += Buffer.byteLength(arg);
  }
  if (bytes > MAX_ARGV_BYTES) return deny("Command line is too long");

  const [tool = "", ...args] = argv;
  if (!/^[a-z0-9][a-z0-9._+-]*$/.test(tool)) {
    return deny("The executable must be a bare command name (no paths)");
  }
  if (tool === "git") return evaluateGit(args);
  if (PACKAGE_MANAGERS.has(tool)) return evaluatePackageManager(tool, args);
  if (SIMPLE_COMMANDS.has(tool)) return evaluateSimple(tool, args);
  return deny(`${tool} is not an allowed command`);
}
