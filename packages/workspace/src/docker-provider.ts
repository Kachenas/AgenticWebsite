import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chown, lstat, mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { CommandResult, WorkspaceResourceLimits } from "@atlas/contracts";

import { spawnBounded } from "./process.js";
import {
  WorkspaceError,
  type BackgroundInput,
  type CommandInput,
  type CreateWorkspaceInput,
  type ProvisionedWorkspace,
  type RuntimeStatus,
  type WorkspaceProvider,
} from "./provider.js";

export const LOCAL_DOCKER_PROVIDER = "local-docker";
export const CONTAINER_ROOT = "/workspace";
/** Non-root user baked into the image; see packages/workspace/docker/Dockerfile. */
export const DEFAULT_CONTAINER_USER = "10001:10001";
export const MANAGED_LABEL = "atlas.managed";
export const WORKSPACE_LABEL = "atlas.workspace";

/** Build context shipped with this package (Dockerfile, gitconfig, fsops.mjs). */
export const IMAGE_CONTEXT_DIR = fileURLToPath(new URL("../docker/", import.meta.url));
const IMAGE_FILES = [
  "Dockerfile",
  "gitconfig",
  "fsops.mjs",
  "killall.mjs",
  "static-server.mjs",
] as const;

/**
 * Image tag derived from the build context, so changing the Dockerfile or a helper script
 * always produces (and builds) a new image instead of silently reusing a stale one.
 */
export function defaultWorkspaceImage(): string {
  const hash = createHash("sha256");
  for (const file of IMAGE_FILES) {
    hash.update(file);
    hash.update(readFileSync(path.join(IMAGE_CONTEXT_DIR, file)));
  }
  return `atlas-workspace:${hash.digest("hex").slice(0, 12)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLI_TIMEOUT_MS = 30_000;
const CLI_OUTPUT_BYTES = 64 * 1024;

export function containerName(workspaceId: string): string {
  if (!UUID.test(workspaceId)) throw new WorkspaceError("invalid_input", "Invalid workspace id");
  return `atlas-ws-${workspaceId.toLowerCase()}`;
}

export interface RunArgsInput {
  workspaceId: string;
  projectId: string;
  hostDir: string;
  image: string;
  user: string;
  limits: WorkspaceResourceLimits;
}

/** True for `registry.host[:port]/name...` references (a dot or port in the first segment). */
export function isRegistryImage(image: string): boolean {
  const first = image.split("/")[0] ?? "";
  return (
    image.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")
  );
}

/**
 * `docker run` arguments for a workspace container (ARCHITECTURE.md §11.2, PROJECT.md §9).
 * Pure so the hardening flags can be asserted in unit tests.
 */
export function buildRunArgs(input: RunArgsInput): string[] {
  if (!UUID.test(input.projectId)) throw new WorkspaceError("invalid_input", "Invalid project id");
  if (!path.isAbsolute(input.hostDir) || /[,"'\n\r=]/.test(input.hostDir)) {
    // `--mount` is comma-separated; reject anything that could inject mount options.
    throw new WorkspaceError("invalid_input", "Workspace directory path is not supported");
  }
  if (!/^\d+:\d+$/.test(input.user) || input.user.startsWith("0:")) {
    throw new WorkspaceError("invalid_input", "Workspace user must be a non-root uid:gid");
  }
  const { limits } = input;
  return [
    "run",
    "--detach",
    "--name",
    containerName(input.workspaceId),
    "--label",
    `${MANAGED_LABEL}=true`,
    "--label",
    `${WORKSPACE_LABEL}=${input.workspaceId}`,
    "--label",
    `atlas.project=${input.projectId}`,
    "--user",
    input.user,
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${String(limits.tmpfsMb)}m,mode=1777`,
    "--cpus",
    String(limits.cpus),
    "--memory",
    `${String(limits.memoryMb)}m`,
    "--memory-swap",
    `${String(limits.memoryMb)}m`,
    "--pids-limit",
    String(limits.pidsLimit),
    "--ulimit",
    "nofile=4096:4096",
    "--restart",
    "no",
    "--stop-timeout",
    "5",
    // The only mount: the assigned workspace. Never the Docker socket, home, SSH, or credentials.
    "--mount",
    `type=bind,source=${input.hostDir},target=${CONTAINER_ROOT}`,
    "--workdir",
    CONTAINER_ROOT,
    input.image,
  ];
}

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

export interface LocalDockerProviderOptions {
  /** Absolute host directory holding one sub-directory per workspace. */
  workspaceRoot: string;
  image?: string;
  user?: string;
  dockerBinary?: string;
}

/**
 * Local Docker workspace provider (ARCHITECTURE.md §4.6, §11). Drives the Docker CLI with
 * argument arrays (never a shell). Workspace files live on the host under `workspaceRoot` and
 * survive container removal, so interrupted work is recoverable.
 */
export class LocalDockerWorkspaceProvider implements WorkspaceProvider {
  readonly name = LOCAL_DOCKER_PROVIDER;
  readonly containerRoot = CONTAINER_ROOT;
  readonly image: string;
  private readonly user: string;
  private readonly docker: string;
  private readonly workspaceRoot: string;

  constructor(options: LocalDockerProviderOptions) {
    if (!path.isAbsolute(options.workspaceRoot)) {
      throw new WorkspaceError("invalid_input", "workspaceRoot must be an absolute path");
    }
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.image = options.image ?? defaultWorkspaceImage();
    this.user = options.user ?? DEFAULT_CONTAINER_USER;
    this.docker = options.dockerBinary ?? "docker";
  }

  /** Build the workspace image from the bundled context if it is not present. */
  async ensureImage(): Promise<void> {
    const inspect = await this.cli(["image", "inspect", "--format", "{{.Id}}", this.image]);
    if (inspect.exitCode === 0) return;
    // A registry image (e.g. ECR, built and scanned in CI) is pulled, never rebuilt locally.
    if (isRegistryImage(this.image)) {
      const pull = await this.cli(["pull", "--quiet", this.image], 600_000);
      if (pull.exitCode !== 0) {
        throw new WorkspaceError("provider_error", `Pulling workspace image ${this.image} failed`);
      }
      return;
    }
    const build = await this.cli(["build", "--tag", this.image, IMAGE_CONTEXT_DIR], 600_000);
    if (build.exitCode !== 0) {
      throw new WorkspaceError("provider_error", `Building workspace image ${this.image} failed`);
    }
  }

  async create(input: CreateWorkspaceInput): Promise<ProvisionedWorkspace> {
    const name = containerName(input.workspaceId);
    const hostDir = await this.ensureHostDir(input.workspaceId);
    await this.ensureImage();

    let state = await this.inspectState(name);
    // A container from an older image lacks current helpers: recreate it (files persist).
    if (state !== "missing" && (await this.containerImage(name)) !== this.image) {
      await this.destroy(input.workspaceId);
      state = "missing";
    }
    if (state === "missing") {
      const args = buildRunArgs({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        hostDir,
        image: this.image,
        user: this.user,
        limits: input.limits,
      });
      const run = await this.cli(args, 120_000);
      // A concurrent create may have won the name; re-inspect instead of failing.
      if (run.exitCode !== 0) state = await this.inspectState(name);
      else state = "running";
      if (state === "missing") {
        throw new WorkspaceError("provider_error", "Starting the workspace container failed");
      }
    }
    if (state === "stopped") {
      const start = await this.cli(["start", name]);
      if (start.exitCode !== 0) {
        throw new WorkspaceError("provider_error", "Restarting the workspace container failed");
      }
    }
    // /tmp is an empty tmpfs after every (re)start.
    await this.cli(["exec", name, "mkdir", "-p", "/tmp/home"]);
    return { workspaceId: input.workspaceId, externalId: name, image: this.image };
  }

  async execute(workspaceId: string, input: CommandInput): Promise<CommandResult> {
    const name = containerName(workspaceId);
    const cwd = input.cwd ?? CONTAINER_ROOT;
    if (
      !path.posix.isAbsolute(cwd) ||
      path.posix.normalize(cwd) !== cwd ||
      !isWithin(CONTAINER_ROOT, cwd)
    ) {
      throw new WorkspaceError("invalid_input", "Working directory must be inside the workspace");
    }
    if (input.argv.length === 0) throw new WorkspaceError("invalid_input", "Command is empty");
    const seconds = Math.max(1, Math.ceil(input.timeoutMs / 1000));
    const args = [
      "exec",
      ...(input.stdin === undefined ? [] : ["--interactive"]),
      "--workdir",
      cwd,
      name,
      // In-container timeout so the process dies even if the docker CLI is killed.
      "timeout",
      "-s",
      "KILL",
      String(seconds),
      ...input.argv,
    ];
    const result = await spawnBounded(this.docker, args, {
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      maxOutputBytes: input.maxOutputBytes,
      hardTimeoutMs: seconds * 1000 + 10_000,
      killAfterOutputBytes: Math.max(input.maxOutputBytes * 16, 16 * 1024 * 1024),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    // Killing the docker CLI does not stop the process inside the container.
    if (result.killedByAbort || result.killedByTimeout || result.killedByOutput) {
      await this.killProcesses(workspaceId);
    }
    const stderr = result.stderr.text();
    if (
      result.exitCode !== null &&
      result.exitCode >= 125 &&
      /Error response from daemon|No such container|is not running/.test(stderr)
    ) {
      throw new WorkspaceError("workspace_unavailable", "The workspace container is not running");
    }
    const timedOut =
      result.killedByTimeout ||
      (result.exitCode === 137 && result.durationMs >= seconds * 1000 - 250);
    return {
      exitCode: result.killedByAbort || result.killedByTimeout ? null : result.exitCode,
      stdout: result.stdout.text(),
      stderr,
      stdoutTruncated: result.stdout.truncated,
      stderrTruncated: result.stderr.truncated,
      timedOut,
      cancelled: result.killedByAbort,
      durationMs: result.durationMs,
    };
  }

  async startBackground(workspaceId: string, input: BackgroundInput): Promise<void> {
    const name = containerName(workspaceId);
    const inside = (p: string) => path.posix.normalize(p) === p && isWithin(CONTAINER_ROOT, p);
    const inTmp = (p: string) => /^\/tmp\/[A-Za-z0-9._-]+$/.test(p);
    if (
      !inside(input.cwd) ||
      !inTmp(input.pidFile) ||
      !inTmp(input.logFile) ||
      input.argv.length === 0
    ) {
      throw new WorkspaceError("invalid_input", "Invalid background process request");
    }
    const env = Object.entries(input.env ?? {}).flatMap(([key, value]) => {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || /[\0\n\r]/.test(value)) {
        throw new WorkspaceError("invalid_input", "Invalid environment variable");
      }
      return ["--env", `${key}=${value}`];
    });
    // Arguments are passed positionally to a fixed script, never interpolated into it.
    const script = 'pid="$0"; log="$1"; shift; echo $$ > "$pid"; exec "$@" > "$log" 2>&1';
    const result = await this.cli([
      "exec",
      "--detach",
      "--workdir",
      input.cwd,
      ...env,
      name,
      "setsid",
      "sh",
      "-c",
      script,
      input.pidFile,
      input.logFile,
      ...input.argv,
    ]);
    if (result.exitCode !== 0) {
      throw new WorkspaceError("workspace_unavailable", "Starting the background process failed");
    }
  }

  async killProcesses(workspaceId: string): Promise<void> {
    const name = containerName(workspaceId);
    const reaped = await this.cli(["exec", name, "node", "/opt/atlas/killall.mjs"]).catch(
      () => null,
    );
    if (reaped?.exitCode === 0) return;
    // Fallback when the reaper cannot start (e.g. the pids limit is exhausted): restart the
    // container. Workspace files are on the bind mount and survive; /tmp is reset.
    await this.cli(["restart", "-t", "0", name]).catch(() => undefined);
    await this.cli(["exec", name, "mkdir", "-p", "/tmp/home"]).catch(() => undefined);
  }

  async getStatus(
    workspaceId: string,
    options: { measureDisk?: boolean } = {},
  ): Promise<RuntimeStatus> {
    const state = await this.inspectState(containerName(workspaceId));
    if (state !== "running" || !options.measureDisk) return { state, diskUsageBytes: null };
    const du = await this.cli(["exec", containerName(workspaceId), "du", "-sk", CONTAINER_ROOT]);
    const kb = Number.parseInt(du.stdout.split(/\s/)[0] ?? "", 10);
    return { state, diskUsageBytes: du.exitCode === 0 && Number.isFinite(kb) ? kb * 1024 : null };
  }

  async destroy(workspaceId: string): Promise<void> {
    const result = await this.cli(["rm", "--force", containerName(workspaceId)]);
    if (result.exitCode !== 0 && !/No such container/i.test(result.stderr)) {
      throw new WorkspaceError("provider_error", "Removing the workspace container failed");
    }
  }

  async purgeFiles(workspaceId: string): Promise<boolean> {
    const name = containerName(workspaceId);
    if ((await this.inspectState(name)) !== "missing") {
      throw new WorkspaceError("invalid_input", "Remove the workspace container before its files");
    }
    let rootReal: string;
    try {
      rootReal = await realpath(this.workspaceRoot);
    } catch {
      return false;
    }
    const dir = path.join(rootReal, workspaceId.toLowerCase());
    const stat = await lstat(dir).catch(() => null);
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isDirectory() || !isWithin(rootReal, await realpath(dir))) {
      throw new WorkspaceError("invalid_input", "Workspace directory is not a plain directory");
    }
    if (/[,"'\n\r=]/.test(dir)) {
      throw new WorkspaceError("invalid_input", "Workspace directory path is not supported");
    }
    await this.ensureImage();
    // Files may belong to the container user, so they are deleted by a throwaway container with
    // the same user, no network, and only this directory mounted.
    const purge = await this.cli(
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        this.user,
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
        "--label",
        `${MANAGED_LABEL}-purge=true`,
        "--mount",
        `type=bind,source=${dir},target=/purge`,
        "--entrypoint",
        "find",
        this.image,
        "/purge",
        "-mindepth",
        "1",
        "-delete",
      ],
      300_000,
    );
    if (purge.exitCode !== 0) {
      throw new WorkspaceError("provider_error", "Deleting the workspace files failed");
    }
    await rm(dir, { recursive: true, force: true });
    return true;
  }

  /** Workspace ids of every Atlas-managed container, for reconciliation and cleanup. */
  async listManaged(): Promise<string[]> {
    const result = await this.cli([
      "ps",
      "--all",
      "--filter",
      `label=${MANAGED_LABEL}=true`,
      "--format",
      `{{.Label "${WORKSPACE_LABEL}"}}`,
    ]);
    if (result.exitCode !== 0)
      throw new WorkspaceError("provider_error", "Listing workspace containers failed");
    return result.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => UUID.test(s));
  }

  /** Host directory of a workspace; created owner-only, and never a symlink. */
  private async ensureHostDir(workspaceId: string): Promise<string> {
    containerName(workspaceId);
    await mkdir(this.workspaceRoot, { recursive: true, mode: 0o700 });
    const rootReal = await realpath(this.workspaceRoot);
    const dir = path.join(rootReal, workspaceId.toLowerCase());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !isWithin(rootReal, await realpath(dir))) {
      throw new WorkspaceError("invalid_input", "Workspace directory is not a plain directory");
    }
    // On Linux the container user must own the directory to write to it (Docker Desktop maps
    // ownership; Linux does not). A worker driving the host's Docker runs as root and hands the
    // directory over; the parent stays owner-only.
    if (process.getuid?.() === 0) {
      const [uid = "", gid = ""] = this.user.split(":");
      await chown(dir, Number(uid), Number(gid));
    }
    return dir;
  }

  private async containerImage(name: string): Promise<string | null> {
    const result = await this.cli([
      "inspect",
      "--type",
      "container",
      "--format",
      "{{.Config.Image}}",
      name,
    ]);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  }

  private async inspectState(name: string): Promise<"running" | "stopped" | "missing"> {
    const result = await this.cli([
      "inspect",
      "--type",
      "container",
      "--format",
      "{{.State.Status}}",
      name,
    ]);
    if (result.exitCode !== 0) return "missing";
    return result.stdout.trim() === "running" ? "running" : "stopped";
  }

  private async cli(
    args: readonly string[],
    timeoutMs = CLI_TIMEOUT_MS,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    let result;
    try {
      result = await spawnBounded(this.docker, args, {
        maxOutputBytes: CLI_OUTPUT_BYTES,
        hardTimeoutMs: timeoutMs,
      });
    } catch {
      throw new WorkspaceError("workspace_unavailable", "The Docker CLI could not be started");
    }
    if (result.killedByTimeout)
      throw new WorkspaceError("timeout", `docker ${args[0] ?? ""} timed out`);
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.text(),
      stderr: result.stderr.text(),
    };
  }
}
