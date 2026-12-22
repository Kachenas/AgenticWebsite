import { describe, expect, it } from "vitest";

import { evaluateCommand } from "./policy.js";

const decision = (argv: string[]) => evaluateCommand(argv).decision;

describe("evaluateCommand", () => {
  it("allows ordinary build, test, and inspection commands", () => {
    for (const argv of [
      ["npm", "test"],
      ["npm", "run", "build"],
      ["pnpm", "run", "lint"],
      ["node", "--version"],
      ["ls", "-la"],
      ["grep", "-rn", "TODO", "src"],
      ["git", "status"],
      ["git", "diff", "--stat"],
      ["git", "commit", "-m", "feat: x"],
      ["mkdir", "-p", "src/components"],
      ["rm", "-rf", "dist"],
      ["find", "src", "-name", "*.ts"],
    ]) {
      expect(decision(argv), argv.join(" ")).toBe("allow");
    }
  });

  it("requires approval for dependency installation and merges", () => {
    expect(evaluateCommand(["npm", "install", "left-pad"])).toMatchObject({
      decision: "requires_approval",
      action: "dependency_install",
    });
    expect(decision(["pnpm", "add", "vue"])).toBe("requires_approval");
    expect(decision(["npm", "ci"])).toBe("requires_approval");
    expect(decision(["yarn", "--silent", "install"])).toBe("requires_approval");
    expect(evaluateCommand(["git", "merge", "main"])).toMatchObject({
      decision: "requires_approval",
      action: "git_merge",
    });
    expect(decision(["git", "rebase", "main"])).toBe("requires_approval");
  });

  it("denies pushing, remotes, git configuration, and global git options", () => {
    for (const argv of [
      ["git", "push", "origin", "main"],
      ["git", "remote", "add", "x", "https://example.com"],
      ["git", "fetch"],
      ["git", "clone", "https://example.com/r.git"],
      ["git", "config", "core.hooksPath", "/tmp"],
      ["git", "-c", "core.sshCommand=sh", "status"],
      ["git", "-C", "/workspace/repo", "status"],
      ["git", "--git-dir=/workspace/repo/.git", "log"],
      ["git", "worktree", "add", "/tmp/x"],
      ["git", "branch", "-D", "main"],
      ["git", "submodule", "update"],
    ]) {
      expect(decision(argv), argv.join(" ")).toBe("deny");
    }
  });

  it("denies shells, paths as executables, and unknown programs", () => {
    for (const argv of [
      ["sh", "-c", "npm install"],
      ["bash", "-c", "id"],
      ["env", "npm", "install"],
      ["xargs", "rm"],
      ["/bin/sh"],
      ["./node_modules/.bin/vite"],
      ["curl", "https://example.com"],
      ["docker", "ps"],
      ["sudo", "id"],
      ["npx", "create-vite"],
      ["timeout", "1", "sh"],
    ]) {
      expect(decision(argv), argv.join(" ")).toBe("deny");
    }
  });

  it("denies package-manager subcommands that publish, configure, or run remote code", () => {
    for (const argv of [
      ["npm", "publish"],
      ["npm", "exec", "vite"],
      ["pnpm", "dlx", "x"],
      ["npm", "config", "set", "registry", "x"],
      ["npm", "login"],
      ["npm", "-g", "ls"],
      ["npm", "--prefix", "/tmp", "test"],
      ["npm"],
    ]) {
      expect(decision(argv), argv.join(" ")).toBe("deny");
    }
  });

  it("protects .git, the workspace root, and paths outside the workspace", () => {
    for (const argv of [
      ["rm", "-rf", ".git"],
      ["rm", "-rf", "."],
      ["rm", "-rf", "/"],
      ["rm", "-rf", "../repo"],
      ["rm", "-rf", "/workspace/repo"],
      ["mv", "a", "src/.git/config"],
      ["cp", "/etc/passwd", "x"],
      ["touch"],
      ["find", ".", "-exec", "sh", "{}", ";"],
      ["find", ".", "-delete"],
    ]) {
      expect(decision(argv), argv.join(" ")).toBe("deny");
    }
    expect(decision(["cp", "/tmp/out.txt", "build/out.txt"])).toBe("allow");
  });

  it("bounds the command line", () => {
    expect(decision([])).toBe("deny");
    expect(decision(["echo", "a\0b"])).toBe("deny");
    expect(decision(["echo", ...Array.from({ length: 70 }, () => "x")])).toBe("deny");
    expect(decision(["echo", "x".repeat(5_000)])).toBe("deny");
  });

  // Phase 11: bypass attempts found in review. Each would write outside the task worktree, run a
  // helper program, or take over another task's branch (all still inside the container).
  it.each([
    [["cp", "--target-directory=../../repo/.git/hooks", "evil"], "outside"],
    [["mv", "--target-directory=/etc", "x"], "outside"],
    [["cp", "-t", "../../repo", "x"], "outside"],
    [["mkdir", "--parents", "../other-task"], "outside"],
    [["sort", "-o", "../../repo/.git/hooks/post-checkout", "x"], "output file"],
    [["sort", "-o../x", "x"], "output file"],
    [["sort", "--output=../x", "x"], "output file"],
    [["uniq", "in.txt", "../../repo/.git/config"], "output file"],
    [["find", ".", "-fls", "../x"], "-fls"],
    [["git", "diff", "--output=../../repo/.git/hooks/pre-commit"], "output files"],
    [["git", "log", "--output", "/tmp/x"], "output files"],
    [["git", "apply", "--unsafe-paths", "--directory=../..", "p.diff"], "--directory"],
    [["git", "apply", "--directory=../repo", "p.diff"], "--directory"],
    [["git", "grep", "-Osh", "x"], "helper"],
    [["git", "grep", "--open-files-in-pager=sh", "x"], "helper"],
    [["git", "diff", "--ext-diff"], "helper"],
    [["git", "checkout", "--ignore-other-worktrees", "atlas/task-t2"], "other tasks"],
    [["git", "switch", "--ignore-other-worktrees", "main"], "other tasks"],
  ])("denies the bypass %j", (argv, reason) => {
    const result = evaluateCommand(argv);
    expect(result.decision).toBe("deny");
    expect(result.decision === "deny" ? result.reason : "").toContain(reason);
  });

  it("still allows the safe forms of those commands", () => {
    for (const argv of [
      ["sort", "-r", "names.txt"],
      ["uniq", "-c", "names.txt"],
      ["cp", "--recursive", "src", "backup"],
      ["git", "diff", "--stat"],
      ["git", "grep", "-n", "TODO"],
      ["git", "apply", "--check", "p.diff"],
      ["find", "src", "-name", "*.js"],
    ]) {
      expect(decision(argv), argv.join(" ")).toBe("allow");
    }
  });
});
