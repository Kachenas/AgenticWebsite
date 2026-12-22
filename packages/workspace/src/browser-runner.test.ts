import { describe, expect, it } from "vitest";

import { buildBrowserRunArgs } from "./browser-runner.js";

const input = {
  runId: "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f",
  workspaceId: "0b6a4c1e-2f3d-4e5a-8b7c-9d0e1f2a3b4c",
  artifactDir: "/srv/atlas/storage/tmp/qa/run",
  image: "atlas-qa-browser:test",
  limits: { cpus: 2, memoryMb: 2048, pidsLimit: 512 },
};
const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];

describe("buildBrowserRunArgs", () => {
  it("joins only the workspace's network namespace and mounts only the artifacts directory", () => {
    const argv = buildBrowserRunArgs(input);
    expect(flag(argv, "--network")).toBe("container:atlas-ws-0b6a4c1e-2f3d-4e5a-8b7c-9d0e1f2a3b4c");
    const mounts = argv.filter((_, i) => ["--mount", "-v", "--volume"].includes(argv[i - 1] ?? ""));
    expect(mounts).toEqual(["type=bind,source=/srv/atlas/storage/tmp/qa/run,target=/artifacts"]);
    expect(argv.join(" ")).not.toMatch(/\/workspace|docker\.sock|--privileged|--ipc/);
  });

  it("applies the hardening baseline", () => {
    const argv = buildBrowserRunArgs(input);
    expect(flag(argv, "--user")).toBe("pwuser");
    expect(flag(argv, "--cap-drop")).toBe("ALL");
    expect(flag(argv, "--security-opt")).toBe("no-new-privileges");
    expect(argv).toContain("--read-only");
    expect(flag(argv, "--memory")).toBe("2048m");
    expect(flag(argv, "--pids-limit")).toBe("512");
    expect(argv.slice(-3)).toEqual(["atlas-qa-browser:test", "node", "/opt/atlas/qa-runner.mjs"]);
  });

  it("rejects malformed ids and mount injection", () => {
    expect(() => buildBrowserRunArgs({ ...input, runId: "x" })).toThrow();
    expect(() => buildBrowserRunArgs({ ...input, workspaceId: "../x" })).toThrow();
    expect(() =>
      buildBrowserRunArgs({ ...input, artifactDir: "/a,source=/var/run/docker.sock" }),
    ).toThrow();
  });
});
