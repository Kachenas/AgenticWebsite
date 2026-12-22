import { describe, expect, it } from "vitest";

import { buildRunArgs, containerName } from "./docker-provider.js";
import { normaliseRelativePath } from "./paths.js";
import { taskBranchName, worktreePathFor } from "./session.js";

const WORKSPACE_ID = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const PROJECT_ID = "0b6a4c1e-2f3d-4e5a-8b7c-9d0e1f2a3b4c";
const LIMITS = {
  cpus: 2,
  memoryMb: 2048,
  pidsLimit: 256,
  tmpfsMb: 256,
  diskLimitMb: 2048,
  maxCommandSeconds: 300,
  maxOutputBytes: 65_536,
};

function args(overrides: Partial<Parameters<typeof buildRunArgs>[0]> = {}) {
  return buildRunArgs({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    hostDir: "/srv/atlas/storage/workspaces/6f1c2d1e",
    image: "atlas-workspace:1",
    user: "10001:10001",
    limits: LIMITS,
    ...overrides,
  });
}

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

describe("buildRunArgs", () => {
  it("applies the isolation baseline", () => {
    const argv = args();
    expect(flag(argv, "--network")).toBe("none");
    expect(flag(argv, "--cap-drop")).toBe("ALL");
    expect(flag(argv, "--security-opt")).toBe("no-new-privileges");
    expect(argv).toContain("--read-only");
    expect(flag(argv, "--user")).toBe("10001:10001");
    expect(flag(argv, "--cpus")).toBe("2");
    expect(flag(argv, "--memory")).toBe("2048m");
    expect(flag(argv, "--memory-swap")).toBe("2048m");
    expect(flag(argv, "--pids-limit")).toBe("256");
    expect(flag(argv, "--tmpfs")).toBe("/tmp:rw,nosuid,nodev,size=256m,mode=1777");
    expect(argv).not.toContain("--privileged");
    expect(argv.at(-1)).toBe("atlas-workspace:1");
  });

  it("mounts only the assigned workspace and never the Docker socket", () => {
    const argv = args();
    const mounts = argv.filter((_, i) => ["--mount", "-v", "--volume"].includes(argv[i - 1] ?? ""));
    expect(mounts).toEqual([
      "type=bind,source=/srv/atlas/storage/workspaces/6f1c2d1e,target=/workspace",
    ]);
    expect(argv.join(" ")).not.toMatch(/docker\.sock|\.ssh|\.aws|\.docker/);
    expect(argv).not.toContain("--env");
    expect(argv).not.toContain("-e");
  });

  it("rejects mount-option injection, root users, and malformed ids", () => {
    expect(() => args({ hostDir: "/srv/ws,source=/var/run/docker.sock" })).toThrow();
    expect(() => args({ hostDir: "relative/dir" })).toThrow();
    expect(() => args({ user: "0:0" })).toThrow();
    expect(() => args({ user: "root" })).toThrow();
    expect(() => args({ projectId: "x" })).toThrow();
    expect(() => containerName("../../etc")).toThrow();
  });
});

describe("normaliseRelativePath", () => {
  it("normalises ordinary relative paths", () => {
    expect(normaliseRelativePath("src/./app.ts")).toBe("src/app.ts");
    expect(normaliseRelativePath("src/lib/../app.ts")).toBe("src/app.ts");
    expect(normaliseRelativePath("", { allowRoot: true })).toBe(".");
    expect(normaliseRelativePath("./", { allowRoot: true })).toBe(".");
  });

  it("rejects escapes, absolute paths, .git, and control characters", () => {
    for (const bad of [
      "../x",
      "src/../../x",
      "/etc/passwd",
      "C:/x",
      ".git/config",
      "a/.git/HEAD",
      "a\0b",
      "a\nb",
      ".",
    ]) {
      expect(() => normaliseRelativePath(bad), bad).toThrow();
    }
    expect(() => normaliseRelativePath("x".repeat(1_025))).toThrow();
  });
});

describe("task branches", () => {
  it("derives safe branch names and worktree paths", () => {
    expect(taskBranchName("T3")).toBe("atlas/task-t3");
    expect(taskBranchName("Build: Home page!")).toBe("atlas/task-build-home-page");
    expect(worktreePathFor("atlas/task-t3")).toBe("/workspace/worktrees/task-t3");
    expect(() => taskBranchName("!!!")).toThrow();
    expect(() => worktreePathFor("atlas/../../etc")).toThrow();
  });
});

describe("isRegistryImage", () => {
  it("recognises registry references and leaves local tags to be built", async () => {
    const { isRegistryImage } = await import("./docker-provider.js");
    expect(
      isRegistryImage("123456789012.dkr.ecr.us-east-1.amazonaws.com/atlas-workspace:abc"),
    ).toBe(true);
    expect(isRegistryImage("localhost:5000/atlas-workspace:1")).toBe(true);
    expect(isRegistryImage("atlas-workspace:09274ec2b824")).toBe(false);
    expect(isRegistryImage("library/node:24")).toBe(false);
  });
});
