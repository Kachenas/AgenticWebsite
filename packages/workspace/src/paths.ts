import path from "node:path";

/**
 * Lexical validation of agent-supplied workspace paths (ADR-009). This is the first check;
 * the in-container helper (`fsops.mjs`) re-checks with realpath so symlinks cannot escape.
 */

export const MAX_PATH_LENGTH = 1_024;

export class WorkspacePathError extends Error {
  override readonly name = "WorkspacePathError";
  constructor(
    readonly code: "invalid_path" | "outside_workspace",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Normalise a relative path and ensure it stays inside the workspace root and outside `.git`.
 * Returns the normalised relative path (`.` for the root itself).
 */
export function normaliseRelativePath(
  input: string,
  options: { allowRoot?: boolean } = {},
): string {
  if (input.length === 0) {
    if (options.allowRoot) return ".";
    throw new WorkspacePathError("invalid_path", "Path is empty");
  }
  if (input.length > MAX_PATH_LENGTH) {
    throw new WorkspacePathError(
      "invalid_path",
      `Path is longer than ${String(MAX_PATH_LENGTH)} characters`,
    );
  }
  if (input.includes("\0") || /[\r\n]/.test(input)) {
    throw new WorkspacePathError("invalid_path", "Path contains control characters");
  }
  const posix = input.replaceAll("\\", "/");
  if (posix.startsWith("/") || /^[A-Za-z]:\//.test(posix)) {
    throw new WorkspacePathError("invalid_path", "Path must be relative to the workspace");
  }
  const normalised = path.posix.normalize(posix).replace(/\/+$/, "");
  if (normalised === ".." || normalised.startsWith("../")) {
    throw new WorkspacePathError("outside_workspace", "Path escapes the workspace");
  }
  if (normalised === "." || normalised === "") {
    if (options.allowRoot) return ".";
    throw new WorkspacePathError("invalid_path", "Path must name a file inside the workspace");
  }
  if (normalised.split("/").some((segment) => segment === ".git")) {
    throw new WorkspacePathError("invalid_path", "Paths inside .git are not accessible");
  }
  return normalised;
}

/** Join a validated relative path onto an absolute container root. */
export function resolveInRoot(root: string, relative: string): string {
  const resolved = path.posix.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(`${root}/`)) {
    throw new WorkspacePathError("outside_workspace", "Path escapes the workspace");
  }
  return resolved;
}
