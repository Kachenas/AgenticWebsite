import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  LocalDockerWorkspaceProvider,
  WorkspaceOperationError,
  WorkspaceSession,
  commitWorktree,
  ensureTaskWorktree,
  worktreeStatus,
  type SessionLimits,
} from "../src/index.js";

/**
 * Real-Docker checks of the isolation baseline (ARCHITECTURE.md §11.2) and broker operations.
 * Requires a running Docker daemon; the workspace image is built on first run.
 */

const LIMITS = {
  cpus: 1,
  memoryMb: 512,
  pidsLimit: 128,
  tmpfsMb: 64,
  diskLimitMb: 256,
  maxCommandSeconds: 20,
  maxOutputBytes: 16 * 1024,
};
const SESSION_LIMITS: SessionLimits = {
  maxCommandSeconds: LIMITS.maxCommandSeconds,
  maxOutputBytes: LIMITS.maxOutputBytes,
  diskLimitMb: LIMITS.diskLimitMb,
  maxReadBytes: 64 * 1024,
  maxWriteBytes: 256 * 1024,
};

let root: string;
let provider: LocalDockerWorkspaceProvider;
const workspaceId = randomUUID();
const projectId = randomUUID();

const run = (
  argv: string[],
  extra: { timeoutMs?: number; signal?: AbortSignal; cwd?: string } = {},
) =>
  provider.execute(workspaceId, {
    argv,
    timeoutMs: extra.timeoutMs ?? 20_000,
    maxOutputBytes: LIMITS.maxOutputBytes,
    ...(extra.signal ? { signal: extra.signal } : {}),
    ...(extra.cwd ? { cwd: extra.cwd } : {}),
  });

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "atlas-ws-test-"));
  provider = new LocalDockerWorkspaceProvider({ workspaceRoot: root });
  await provider.create({ workspaceId, projectId, limits: LIMITS });
});

afterAll(async () => {
  await provider.destroy(workspaceId);
  await rm(root, { recursive: true, force: true });
});

describe("isolation baseline", () => {
  it("runs as a non-root user with a read-only root filesystem", async () => {
    expect((await run(["id", "-u"])).stdout.trim()).toBe("10001");
    const touch = await run(["touch", "/etc/atlas"]);
    expect(touch.exitCode).not.toBe(0);
    expect(touch.stderr).toMatch(/Read-only file system/);
  });

  it("has no network, no Docker socket, and no host secrets in the environment", async () => {
    const net = await run([
      "node",
      "-e",
      "require('net').connect(443,'1.1.1.1').on('error',e=>{console.log(e.code);process.exit(3)})",
    ]);
    expect(net.exitCode).toBe(3);
    expect(net.stdout).toMatch(/ENETUNREACH|EHOSTUNREACH|EAI_AGAIN/);
    expect((await run(["ls", "/var/run/docker.sock"])).exitCode).not.toBe(0);
    const env = (await run(["node", "-e", "console.log(Object.keys(process.env).join('\\n'))"]))
      .stdout;
    expect(env).not.toMatch(/ANTHROPIC|OPENAI|AWS_|DATABASE_URL|REDIS_URL|SSH_AUTH_SOCK|GITHUB/);
  });

  it("cannot see host files outside the workspace", async () => {
    const hostHome = process.env["HOME"] ?? "/Users";
    expect((await run(["ls", hostHome])).exitCode).not.toBe(0);
    const mounts = (await run(["cat", "/proc/mounts"])).stdout;
    const binds = mounts.split("\n").filter((line) => line.includes(" /workspace "));
    expect(binds).toHaveLength(1);
  });

  it("applies process and memory limits", async () => {
    expect((await run(["cat", "/sys/fs/cgroup/pids.max"])).stdout.trim()).toBe("128");
    expect((await run(["cat", "/sys/fs/cgroup/memory.max"])).stdout.trim()).toBe(
      String(512 * 1024 * 1024),
    );
  });

  it("files written in the container land only in the workspace directory on the host", async () => {
    await run(["node", "-e", "require('fs').writeFileSync('/workspace/probe.txt','hello')"]);
    expect(await readFile(path.join(root, workspaceId, "probe.txt"), "utf8")).toBe("hello");
  });
});

describe("command execution", () => {
  it("reports exit codes and bounded output", async () => {
    expect((await run(["false"])).exitCode).toBe(1);
    const noisy = await run(["node", "-e", "process.stdout.write('x'.repeat(100000))"]);
    expect(noisy.exitCode).toBe(0);
    expect(noisy.stdout).toHaveLength(LIMITS.maxOutputBytes);
    expect(noisy.stdoutTruncated).toBe(true);
  });

  it("kills commands that exceed their timeout", async () => {
    const started = Date.now();
    const result = await run(["node", "-e", "setTimeout(()=>{},60000)"], { timeoutMs: 1_000 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await run(["true"])).exitCode).toBe(0);
  });

  it("cancels a running command and kills its processes", async () => {
    const controller = new AbortController();
    const pending = run(["node", "-e", "setTimeout(()=>{},60000)"], { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    controller.abort();
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.exitCode).toBeNull();
    const ps = await run(["ps", "-o", "args"]);
    expect(ps.stdout).not.toMatch(/setTimeout/);
  });

  it("rejects a working directory outside the workspace", async () => {
    await expect(run(["ls"], { cwd: "/etc" })).rejects.toThrow(/inside the workspace/);
    await expect(run(["ls"], { cwd: "/workspace/../etc" })).rejects.toThrow(/inside the workspace/);
  });
});

describe("workspace session", () => {
  let session: WorkspaceSession;
  let worktree: Awaited<ReturnType<typeof ensureTaskWorktree>>;

  beforeAll(async () => {
    worktree = await ensureTaskWorktree(provider, workspaceId, "atlas/task-t1");
    session = new WorkspaceSession(provider, workspaceId, worktree.root, SESSION_LIMITS);
  });

  it("creates the task worktree idempotently", async () => {
    expect(worktree.created).toBe(true);
    const again = await ensureTaskWorktree(provider, workspaceId, "atlas/task-t1");
    expect(again).toMatchObject({
      created: false,
      root: worktree.root,
      baseCommit: worktree.baseCommit,
    });
  });

  it("writes, reads, and lists files", async () => {
    await session.writeFile("src/index.html", "<h1>Hotel</h1>\n");
    expect((await session.readFile("src/index.html")).content).toBe("<h1>Hotel</h1>\n");
    const listing = await session.listFiles();
    expect(listing.entries.map((e) => e.path)).toEqual(
      expect.arrayContaining(["src", "src/index.html"]),
    );
    expect(listing.entries.map((e) => e.path)).not.toContain(".git");
  });

  it("refuses symlink escapes, traversal, and .git", async () => {
    await run(["ln", "-s", "/etc/passwd", `${worktree.root}/passwd`]);
    await run(["ln", "-s", "/workspace/repo", `${worktree.root}/repo-link`]);
    await expect(session.readFile("passwd")).rejects.toMatchObject({ code: "outside_workspace" });
    await expect(session.writeFile("passwd", "x")).rejects.toBeInstanceOf(WorkspaceOperationError);
    await expect(session.writeFile("repo-link/evil.txt", "x")).rejects.toMatchObject({
      code: "outside_workspace",
    });
    await expect(session.readFile("../repo/.git/config")).rejects.toMatchObject({
      code: "outside_workspace",
    });
    await expect(session.readFile(".git")).rejects.toMatchObject({ code: "invalid_path" });
    await expect(session.readFile("missing.txt")).rejects.toMatchObject({ code: "not_found" });
  });

  it("applies the command policy before running anything", async () => {
    const install = await session.runAgentCommand(["npm", "install", "left-pad"]);
    expect(install.decision.decision).toBe("requires_approval");
    expect(await session.runAgentCommand(["sh", "-c", "id"])).toMatchObject({
      decision: { decision: "deny" },
    });
    const ok = await session.runAgentCommand(["ls", "src"]);
    expect(ok.decision.decision).toBe("allow");
    expect("result" in ok && ok.result.stdout.trim()).toBe("index.html");
  });

  it("applies patches and refuses patches into .git", async () => {
    const patch = [
      "--- a/src/index.html",
      "+++ b/src/index.html",
      "@@ -1 +1 @@",
      "-<h1>Hotel</h1>",
      "+<h1>Boutique Hotel</h1>",
      "",
    ].join("\n");
    expect((await session.applyPatch(patch)).applied).toBe(true);
    expect((await session.readFile("src/index.html")).content).toBe("<h1>Boutique Hotel</h1>\n");
    await expect(
      session.applyPatch("--- a/.git/config\n+++ b/.git/config\n"),
    ).rejects.toMatchObject({ code: "invalid_path" });
  });

  it("commits the branch and leaves main untouched", async () => {
    await run(["rm", `${worktree.root}/passwd`, `${worktree.root}/repo-link`]);
    const result = await commitWorktree(provider, workspaceId, worktree, "atlas: task t1");
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.changedFiles).toEqual(["src/index.html"]);
    const main = await run(["git", "-C", "/workspace/repo", "ls-files"]);
    expect(main.stdout.trim()).toBe("");
    expect(await worktreeStatus(provider, workspaceId, worktree.root)).toEqual([]);
    const noop = await commitWorktree(provider, workspaceId, worktree, "atlas: nothing");
    expect(noop.commit).toBeNull();
  });

  it("keeps workspace files and uncommitted work when the container is destroyed and recreated", async () => {
    await session.writeFile("wip.txt", "unfinished");
    await provider.destroy(workspaceId);
    expect((await provider.getStatus(workspaceId)).state).toBe("missing");
    await provider.create({ workspaceId, projectId, limits: LIMITS });
    const again = await ensureTaskWorktree(provider, workspaceId, "atlas/task-t1");
    expect(again.created).toBe(false);
    expect(await worktreeStatus(provider, workspaceId, again.root)).toEqual(["?? wip.txt"]);
  });

  it("enforces the disk quota before writes", async () => {
    const tight = new WorkspaceSession(provider, workspaceId, worktree.root, {
      ...SESSION_LIMITS,
      diskLimitMb: 0,
    });
    await expect(tight.writeFile("big.txt", "x")).rejects.toMatchObject({ code: "limit_exceeded" });
  });
});

describe("hardening (Phase 11)", () => {
  it("cannot reach the host machine, other containers, or DNS", async () => {
    const probe = (host: string, port: number) =>
      run([
        "node",
        "-e",
        `require('net').connect(${String(port)},${JSON.stringify(host)}).on('connect',()=>process.exit(0)).on('error',e=>{console.log(e.code);process.exit(3)})`,
      ]);
    for (const [host, port] of [
      ["host.docker.internal", 5442],
      ["172.17.0.1", 5442],
      ["192.168.65.254", 80],
      ["10.0.0.1", 80],
    ] as const) {
      const result = await probe(host, port);
      expect(result.exitCode, `${host}:${String(port)}`).toBe(3);
    }
    const dns = await run([
      "node",
      "-e",
      "require('dns').lookup('registry.npmjs.org',e=>{console.log(e?e.code:'resolved');process.exit(e?3:0)})",
    ]);
    expect(dns.exitCode).toBe(3);
    expect(dns.stdout).toMatch(/EAI_AGAIN|ENOTFOUND/);
  });

  it("never runs git hooks, even ones planted in the repository", async () => {
    const hook = "#!/bin/sh\necho hooked > /workspace/HOOK_RAN\n";
    for (const name of ["post-checkout", "pre-commit", "post-commit"]) {
      await run([
        "sh",
        "-c",
        `printf '${hook}' > /workspace/repo/.git/hooks/${name} && chmod +x /workspace/repo/.git/hooks/${name}`,
      ]);
    }
    const worktree = await ensureTaskWorktree(provider, workspaceId, "atlas/task-hooks");
    await run(["touch", `${worktree.root}/x.txt`]);
    await run(["git", "-C", worktree.root, "add", "x.txt"]);
    await run(["git", "-C", worktree.root, "commit", "-m", "x"]);
    expect((await run(["git", "config", "--system", "core.hooksPath"])).stdout.trim()).toBe(
      "/dev/null",
    );
    expect((await run(["ls", "/workspace/HOOK_RAN"])).exitCode).not.toBe(0);
  });

  it("refuses policy bypasses that hide a path inside a flag", async () => {
    const worktree = await ensureTaskWorktree(provider, workspaceId, "atlas/task-bypass");
    const session = new WorkspaceSession(provider, workspaceId, worktree.root, SESSION_LIMITS);
    await session.writeFile("evil", "#!/bin/sh\n");
    for (const argv of [
      ["cp", "--target-directory=../../repo/.git/hooks", "evil"],
      ["sort", "-o", "../../repo/.git/hooks/post-checkout", "evil"],
      ["git", "diff", "--output=../../repo/.git/hooks/pre-commit"],
    ]) {
      expect((await session.runAgentCommand(argv)).decision.decision, argv.join(" ")).toBe("deny");
    }
    expect((await run(["ls", "/workspace/repo/.git/hooks/evil"])).exitCode).not.toBe(0);
  });
});

describe("purging workspace files (Phase 11)", () => {
  it("refuses while the container exists, then deletes only that workspace's files", async () => {
    const id = randomUUID();
    await provider.create({ workspaceId: id, projectId, limits: LIMITS });
    await provider.execute(id, {
      argv: ["sh", "-c", "mkdir -p /workspace/repo/deep && echo x > /workspace/repo/deep/f"],
      timeoutMs: 10_000,
      maxOutputBytes: 1_024,
    });
    await expect(provider.purgeFiles(id)).rejects.toThrow(/Remove the workspace container/);
    await provider.destroy(id);
    const neighbour = path.join(root, workspaceId, "repo");
    expect(await provider.purgeFiles(id)).toBe(true);
    const { stat } = await import("node:fs/promises");
    await expect(stat(path.join(root, id))).rejects.toThrow();
    // Other workspaces are untouched, and purging again is a no-op.
    expect((await stat(neighbour)).isDirectory()).toBe(true);
    expect(await provider.purgeFiles(id)).toBe(false);
  });
});

describe("host directory safety", () => {
  it("refuses a workspace directory that is a symlink", async () => {
    const id = randomUUID();
    const outside = await mkdtemp(path.join(tmpdir(), "atlas-outside-"));
    await writeFile(path.join(outside, "secret"), "s");
    const { symlink } = await import("node:fs/promises");
    await symlink(outside, path.join(root, id));
    await expect(provider.create({ workspaceId: id, projectId, limits: LIMITS })).rejects.toThrow(
      /plain directory/,
    );
    await rm(outside, { recursive: true, force: true });
  });
});
