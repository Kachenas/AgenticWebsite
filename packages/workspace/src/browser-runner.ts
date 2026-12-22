import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { testRunResultSchema, type TestPlan, type TestRunResult } from "@atlas/contracts";

import { MANAGED_LABEL, containerName, isRegistryImage } from "./docker-provider.js";
import { spawnBounded } from "./process.js";
import { WorkspaceError } from "./provider.js";

/** Build context of the QA browser image (Dockerfile, qa-runner.mjs). */
export const BROWSER_IMAGE_CONTEXT_DIR = fileURLToPath(new URL("../browser/", import.meta.url));
const BROWSER_IMAGE_FILES = ["Dockerfile", "qa-runner.mjs"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARTIFACT_NAME = /^TC[0-9]{1,3}-(?:[a-z0-9-]{1,40}\.png|trace\.zip)$/;

export function defaultBrowserImage(): string {
  const hash = createHash("sha256");
  for (const file of BROWSER_IMAGE_FILES) {
    hash.update(file);
    hash.update(readFileSync(path.join(BROWSER_IMAGE_CONTEXT_DIR, file)));
  }
  return `atlas-qa-browser:${hash.digest("hex").slice(0, 12)}`;
}

export interface BrowserLimits {
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
}

export const DEFAULT_BROWSER_LIMITS: BrowserLimits = { cpus: 2, memoryMb: 2_048, pidsLimit: 512 };

export function browserContainerName(runId: string): string {
  if (!UUID.test(runId)) throw new WorkspaceError("invalid_input", "Invalid run id");
  return `atlas-qa-${runId.toLowerCase()}`;
}

/**
 * `docker run` arguments for a QA browser container. Pure, so the isolation can be asserted:
 * it shares ONLY the workspace container's network namespace (loopback, which has no route
 * out), and the only mount is a fresh artifacts directory. The source code is never mounted.
 */
export function buildBrowserRunArgs(input: {
  runId: string;
  workspaceId: string;
  artifactDir: string;
  image: string;
  limits: BrowserLimits;
}): string[] {
  if (!path.isAbsolute(input.artifactDir) || /[,"'\n\r=]/.test(input.artifactDir)) {
    throw new WorkspaceError("invalid_input", "Artifact directory path is not supported");
  }
  const { limits } = input;
  return [
    "run",
    "--rm",
    "--interactive",
    "--name",
    browserContainerName(input.runId),
    "--label",
    `${MANAGED_LABEL}=true`,
    "--label",
    `atlas.qa-run=${input.runId}`,
    "--network",
    `container:${containerName(input.workspaceId)}`,
    "--user",
    "pwuser",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=512m,mode=1777",
    "--shm-size",
    "512m",
    "--cpus",
    String(limits.cpus),
    "--memory",
    `${String(limits.memoryMb)}m`,
    "--memory-swap",
    `${String(limits.memoryMb)}m`,
    "--pids-limit",
    String(limits.pidsLimit),
    "--mount",
    `type=bind,source=${input.artifactDir},target=/artifacts`,
    input.image,
    "node",
    "/opt/atlas/qa-runner.mjs",
  ];
}

export interface BrowserRunInput {
  runId: string;
  workspaceId: string;
  baseUrl: string;
  plan: TestPlan;
  /** Fresh, empty host directory; the runner writes screenshots and traces here. */
  artifactDir: string;
  stepTimeoutMs: number;
  caseTimeoutMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface BrowserRunOutput {
  result: TestRunResult;
  /** Validated artifact files (absolute host paths) produced by the run. */
  files: { name: string; path: string }[];
}

/** Runs test plans in a hardened Playwright container attached to a workspace's loopback. */
export class DockerBrowserRunner {
  readonly image: string;
  private readonly docker: string;
  private readonly limits: BrowserLimits;

  constructor(options: { image?: string; dockerBinary?: string; limits?: BrowserLimits } = {}) {
    this.image = options.image ?? defaultBrowserImage();
    this.docker = options.dockerBinary ?? "docker";
    this.limits = options.limits ?? DEFAULT_BROWSER_LIMITS;
  }

  async ensureImage(): Promise<void> {
    const inspect = await spawnBounded(
      this.docker,
      ["image", "inspect", "--format", "{{.Id}}", this.image],
      {
        maxOutputBytes: 4_096,
        hardTimeoutMs: 30_000,
      },
    );
    if (inspect.exitCode === 0) return;
    if (isRegistryImage(this.image)) {
      const pull = await spawnBounded(this.docker, ["pull", "--quiet", this.image], {
        maxOutputBytes: 16_384,
        hardTimeoutMs: 600_000,
      });
      if (pull.exitCode !== 0) throw new Error(`Pulling QA browser image ${this.image} failed`);
      return;
    }
    const build = await spawnBounded(
      this.docker,
      ["build", "--tag", this.image, BROWSER_IMAGE_CONTEXT_DIR],
      {
        maxOutputBytes: 64 * 1024,
        hardTimeoutMs: 1_800_000,
      },
    );
    if (build.exitCode !== 0) {
      throw new WorkspaceError(
        "provider_error",
        `Building the QA browser image ${this.image} failed`,
      );
    }
  }

  async run(input: BrowserRunInput): Promise<BrowserRunOutput> {
    await this.ensureImage();
    await mkdir(input.artifactDir, { recursive: true, mode: 0o700 });
    // On Linux, the browser's user (pwuser) must be able to write evidence here. As root (a
    // workspace host), open this fresh, per-run directory; its parent stays owner-only.
    if (process.getuid?.() === 0) await chmod(input.artifactDir, 0o777);
    const args = buildBrowserRunArgs({
      runId: input.runId,
      workspaceId: input.workspaceId,
      artifactDir: await realpath(input.artifactDir),
      image: this.image,
      limits: this.limits,
    });
    const stdin = JSON.stringify({
      baseUrl: input.baseUrl,
      plan: input.plan,
      stepTimeoutMs: input.stepTimeoutMs,
      caseTimeoutMs: input.caseTimeoutMs,
    });
    let run;
    try {
      run = await spawnBounded(this.docker, args, {
        stdin,
        maxOutputBytes: 2 * 1024 * 1024,
        hardTimeoutMs: input.timeoutMs,
        killAfterOutputBytes: 8 * 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } finally {
      // `--rm` removes it on exit; force removal if the CLI was killed (timeout or cancel).
      await spawnBounded(this.docker, ["rm", "--force", browserContainerName(input.runId)], {
        maxOutputBytes: 4_096,
        hardTimeoutMs: 30_000,
      }).catch(() => undefined);
    }
    if (run.killedByAbort) throw new WorkspaceError("cancelled", "The QA run was cancelled");
    if (run.killedByTimeout) throw new WorkspaceError("timeout", "The browser run timed out");
    if (run.exitCode !== 0 || run.stdout.truncated) {
      const detail = run.stderr.text().trim().split("\n").slice(-2).join(" | ").slice(0, 300);
      throw new WorkspaceError(
        "provider_error",
        `The browser run failed${detail ? `: ${detail}` : ""}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout.text());
    } catch {
      throw new WorkspaceError("provider_error", "The browser run returned invalid output");
    }
    const result = testRunResultSchema.parse(parsed);
    return { result, files: await this.collect(input.artifactDir) };
  }

  /** Accept only regular files with expected names written directly in the artifacts dir. */
  private async collect(dir: string): Promise<{ name: string; path: string }[]> {
    const files: { name: string; path: string }[] = [];
    for (const name of await readdir(dir)) {
      if (!ARTIFACT_NAME.test(name)) continue;
      const full = path.join(dir, name);
      const stat = await lstat(full);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 50 * 1024 * 1024)
        files.push({ name, path: full });
    }
    return files.sort((a, b) => a.name.localeCompare(b.name));
  }
}
