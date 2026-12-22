import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { TestPlan } from "@atlas/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { spawnBounded } from "../src/process.js";
import {
  DockerBrowserRunner,
  LocalDockerWorkspaceProvider,
  WorkspaceSession,
  buildBrowserRunArgs,
  ensureTaskWorktree,
  startPreview,
  stopPreview,
  type TaskWorktree,
} from "../src/index.js";

/**
 * Real Docker + Playwright: a workspace preview tested by the isolated QA browser (ADR-010).
 * The first run builds the QA browser image (large download).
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

const PAGE = `<!doctype html>
<html lang="en">
<head><title>Boutique Hotel</title><link rel="stylesheet" href="/missing.css"></head>
<body>
  <main>
    <h1>Our rooms</h1>
    <ul><li>Garden room — $180</li><li>Sea suite — $320</li></ul>
    <form><label for="email">Email</label><input id="email"><button type="button" onclick="document.getElementById('ok').hidden=false">Send inquiry</button></form>
    <p id="ok" hidden>Thanks, we will reply soon</p>
    <img src="https://example.com/tracker.png" alt="">
    <script>fetch("https://example.com/beacon").catch(()=>{})</script>
  </main>
</body>
</html>
`;

let root: string;
let scratch: string;
let provider: LocalDockerWorkspaceProvider;
let runner: DockerBrowserRunner;
let worktree: TaskWorktree;
const workspaceId = randomUUID();

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "atlas-qa-ws-"));
  scratch = await mkdtemp(path.join(tmpdir(), "atlas-qa-out-"));
  provider = new LocalDockerWorkspaceProvider({ workspaceRoot: root });
  runner = new DockerBrowserRunner();
  await provider.create({ workspaceId, projectId: randomUUID(), limits: LIMITS });
  worktree = await ensureTaskWorktree(provider, workspaceId, "atlas/task-t1");
  const session = new WorkspaceSession(provider, workspaceId, worktree.root, {
    maxCommandSeconds: 20,
    maxOutputBytes: 16 * 1024,
    diskLimitMb: 256,
    maxReadBytes: 64 * 1024,
    maxWriteBytes: 64 * 1024,
  });
  await session.writeFile("index.html", PAGE);
  await runner.ensureImage();
}, 1_800_000);

afterAll(async () => {
  await stopPreview(provider, workspaceId);
  await provider.destroy(workspaceId);
  await rm(root, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
});

describe("preview server", () => {
  it("serves the worktree on loopback only and refuses traversal", async () => {
    const preview = await startPreview(provider, workspaceId, worktree.root, { kind: "static" });
    const get = (p: string) =>
      provider.execute(workspaceId, {
        argv: ["node", "-e", `fetch("${preview.baseUrl}${p}").then(r=>console.log(r.status))`],
        timeoutMs: 10_000,
        maxOutputBytes: 1_024,
      });
    expect((await get("/")).stdout.trim()).toBe("200");
    expect((await get("/../repo/.git/config")).stdout.trim()).toBe("404");
    expect((await get("/.git")).stdout.trim()).toBe("404");
    expect((await get("/nope.html")).stdout.trim()).toBe("404");
    await stopPreview(provider, workspaceId);
    expect((await get("/")).exitCode).not.toBe(0);
  });

  it("reports a preview that never starts", async () => {
    await expect(
      startPreview(
        provider,
        workspaceId,
        worktree.root,
        { kind: "script", script: "missing", port: 5000 },
        { readyTimeoutMs: 1_500 },
      ),
    ).rejects.toThrow(/preview did not start/);
  });
});

describe("QA browser", () => {
  it(
    "executes a plan, records real outcomes and evidence, and never reaches outside the preview",
    { timeout: 300_000 },
    async () => {
      const preview = await startPreview(provider, workspaceId, worktree.root, { kind: "static" });
      const plan: TestPlan = {
        summary: "Hotel checks",
        limitations: [],
        cases: [
          {
            key: "TC1",
            title: "Rooms with prices",
            criterion: "Rooms are listed with prices",
            viewport: "desktop",
            severityIfFails: "major",
            steps: [
              { action: "goto", path: "/" },
              { action: "expectTitle", text: "Boutique Hotel" },
              { action: "expectVisible", target: { role: "heading", name: "Our rooms" } },
              { action: "expectText", target: { css: "ul" }, text: "$320" },
              { action: "screenshot", name: "rooms" },
            ],
          },
          {
            key: "TC2",
            title: "Inquiry form",
            criterion: "Visitors can send an inquiry",
            viewport: "mobile",
            severityIfFails: "critical",
            steps: [
              { action: "goto", path: "/" },
              { action: "fill", target: { label: "Email" }, value: "guest@example.com" },
              { action: "click", target: { role: "button", name: "Send inquiry" } },
              { action: "expectVisible", target: { text: "Thanks, we will reply soon" } },
            ],
          },
          {
            key: "TC3",
            title: "Booking button",
            criterion: "Visitors can book a room",
            viewport: "desktop",
            severityIfFails: "major",
            steps: [
              { action: "goto", path: "/" },
              { action: "click", target: { role: "button", name: "Book now" } },
            ],
          },
          {
            key: "TC4",
            title: "No broken resources",
            criterion: "The page loads cleanly",
            viewport: "desktop",
            severityIfFails: "minor",
            steps: [{ action: "goto", path: "/" }, { action: "expectNoFailedRequests" }],
          },
        ],
      };
      const runId = randomUUID();
      const dir = path.join(scratch, runId);
      const { result, files } = await runner.run({
        runId,
        workspaceId,
        baseUrl: preview.baseUrl,
        plan,
        artifactDir: dir,
        stepTimeoutMs: 3_000,
        caseTimeoutMs: 30_000,
        timeoutMs: 180_000,
      });

      const byKey = new Map(result.cases.map((c) => [c.key, c]));
      expect(result.browser).toMatch(/^chromium /);
      expect(byKey.get("TC1")).toMatchObject({ status: "passed", failedStep: null });
      expect(byKey.get("TC2")).toMatchObject({ status: "passed" });
      expect(byKey.get("TC3")).toMatchObject({
        status: "failed",
        failedStep: 1,
        trace: "TC3-trace.zip",
      });
      expect(byKey.get("TC4")).toMatchObject({ status: "failed", failedStep: 1 });
      // The missing stylesheet is a real failed request; the external tracker and beacon are blocked.
      expect(byKey.get("TC4")?.error).toMatch(/Failed requests: .*404 GET \/missing\.css/);
      expect(byKey.get("TC4")?.failedRequests.join(" ")).toMatch(
        /GET https:\/\/example\.com net::ERR_BLOCKED_BY_CLIENT/,
      );
      expect(files.map((f) => f.name)).toEqual(
        expect.arrayContaining([
          "TC1-rooms.png",
          "TC3-failure.png",
          "TC3-trace.zip",
          "TC4-failure.png",
        ]),
      );
      expect(files.map((f) => f.name)).not.toContain("TC1-trace.zip");
      await stopPreview(provider, workspaceId);
    },
  );

  it(
    "runs isolated: non-root, no source mount, loopback only, no external network",
    { timeout: 300_000 },
    async () => {
      const preview = await startPreview(provider, workspaceId, worktree.root, { kind: "static" });
      const runId = randomUUID();
      const args = buildBrowserRunArgs({
        runId,
        workspaceId,
        artifactDir: scratch,
        image: runner.image,
        limits: { cpus: 1, memoryMb: 1024, pidsLimit: 256 },
      });
      // Same container configuration, with a probe instead of the runner.
      const probe = [
        "id -un",
        "test -e /workspace && echo source-visible || echo no-source",
        `node -e 'fetch("${preview.baseUrl}/").then(r=>console.log("preview",r.status))'`,
        `node -e 'fetch("https://example.com").then(()=>console.log("internet"),()=>console.log("no-internet"))'`,
        "touch /usr/x 2>/dev/null && echo rootfs-writable || echo rootfs-readonly",
      ].join("; ");
      const result = await spawnBounded("docker", [...args.slice(0, -2), "sh", "-c", probe], {
        maxOutputBytes: 8_192,
        hardTimeoutMs: 60_000,
      });
      expect(result.stdout.text().split("\n").filter(Boolean)).toEqual([
        "pwuser",
        "no-source",
        "preview 200",
        "no-internet",
        "rootfs-readonly",
      ]);
      await stopPreview(provider, workspaceId);
    },
  );
});
