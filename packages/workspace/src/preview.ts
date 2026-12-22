import path from "node:path";

import type { PreviewSpec } from "@atlas/contracts";

import { normaliseRelativePath, resolveInRoot } from "./paths.js";
import { WorkspaceError, type WorkspaceProvider } from "./provider.js";

/**
 * Preview of a task worktree, served inside the workspace container on 127.0.0.1 (ADR-010).
 * The QA browser shares the container's loopback; nothing is published to the host or network.
 */

export const DEFAULT_PREVIEW_PORT = 4173;
const PID_FILE = "/tmp/atlas-preview.pid";
const LOG_FILE = "/tmp/atlas-preview.log";

export interface PreviewHandle {
  port: number;
  /** URL as seen from inside the workspace network namespace. */
  baseUrl: string;
  /** Container path served (static) or the worktree (script). */
  root: string;
}

async function run(provider: WorkspaceProvider, workspaceId: string, argv: string[], cwd?: string) {
  return provider.execute(workspaceId, {
    argv,
    ...(cwd ? { cwd } : {}),
    timeoutMs: 15_000,
    maxOutputBytes: 8 * 1024,
  });
}

/** Stop the workspace's preview server if one is running (idempotent). */
export async function stopPreview(provider: WorkspaceProvider, workspaceId: string): Promise<void> {
  const script =
    'if [ -f "$0" ]; then p=$(cat "$0"); kill -TERM -"$p" 2>/dev/null; sleep 0.3; kill -KILL -"$p" 2>/dev/null; rm -f "$0"; fi; true';
  await run(provider, workspaceId, ["sh", "-c", script, PID_FILE]).catch(() => undefined);
}

async function staticRoot(
  provider: WorkspaceProvider,
  workspaceId: string,
  worktreeRoot: string,
  root?: string,
): Promise<string> {
  if (root !== undefined) {
    try {
      return resolveInRoot(worktreeRoot, normaliseRelativePath(root, { allowRoot: true }));
    } catch {
      throw new WorkspaceError(
        "invalid_input",
        "Preview root must be a directory inside the worktree",
      );
    }
  }
  const built = await run(provider, workspaceId, [
    "test",
    "-f",
    path.posix.join(worktreeRoot, "dist", "index.html"),
  ]);
  return built.exitCode === 0 ? path.posix.join(worktreeRoot, "dist") : worktreeRoot;
}

/** Start the preview for a worktree and wait until it answers HTTP requests. */
export async function startPreview(
  provider: WorkspaceProvider,
  workspaceId: string,
  worktreeRoot: string,
  spec: PreviewSpec,
  options: { readyTimeoutMs?: number } = {},
): Promise<PreviewHandle> {
  await stopPreview(provider, workspaceId);
  let port: number;
  let root: string;
  if (spec.kind === "static") {
    port = DEFAULT_PREVIEW_PORT;
    root = await staticRoot(provider, workspaceId, worktreeRoot, spec.root);
    await provider.startBackground(workspaceId, {
      argv: ["node", "/opt/atlas/static-server.mjs", root, String(port)],
      cwd: worktreeRoot,
      pidFile: PID_FILE,
      logFile: LOG_FILE,
    });
  } else {
    port = spec.port;
    root = worktreeRoot;
    await provider.startBackground(workspaceId, {
      argv: ["npm", "run", spec.script],
      cwd: worktreeRoot,
      env: { PORT: String(port), HOST: "127.0.0.1" },
      pidFile: PID_FILE,
      logFile: LOG_FILE,
    });
  }

  const probe = `fetch("http://127.0.0.1:${String(port)}/").then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(2))`;
  const deadline = Date.now() + (options.readyTimeoutMs ?? 20_000);
  for (;;) {
    const result = await run(provider, workspaceId, ["node", "-e", probe]);
    if (result.exitCode === 0) return { port, baseUrl: `http://127.0.0.1:${String(port)}`, root };
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  // Output comes from the sandbox (no host secrets); keep a short excerpt for diagnosis.
  const log = await run(provider, workspaceId, ["tail", "-n", "5", LOG_FILE]).catch(() => null);
  await stopPreview(provider, workspaceId);
  const detail = log?.stdout.trim().split("\n").join(" | ").slice(0, 300);
  throw new WorkspaceError(
    "workspace_unavailable",
    `The preview did not start${detail ? `: ${detail}` : ""}`,
  );
}
