import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  LocalDockerWorkspaceProvider,
  RemoteWorkspaceProvider,
  WorkspaceHost,
  type WorkspaceProvider,
} from "../src/index.js";

/**
 * One contract, two implementations (ADR-017): the local Docker provider and the remote provider
 * talking to a workspace host must behave the same, including isolation, timeouts,
 * cancellation, background processes, and cleanup. Requires Docker.
 */

const LIMITS = {
  cpus: 1,
  memoryMb: 256,
  pidsLimit: 64,
  tmpfsMb: 32,
  diskLimitMb: 128,
  maxCommandSeconds: 20,
  maxOutputBytes: 16 * 1024,
};
const SECRET = randomBytes(32).toString("hex");

let root: string;
let local: LocalDockerWorkspaceProvider;
let host: WorkspaceHost;
let remote: RemoteWorkspaceProvider;
const created: string[] = [];

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "atlas-contract-"));
  local = new LocalDockerWorkspaceProvider({ workspaceRoot: root });
  host = new WorkspaceHost({ provider: local, secret: SECRET, port: 0 });
  await host.start();
  remote = new RemoteWorkspaceProvider({
    url: `http://127.0.0.1:${String(host.port)}`,
    secret: SECRET,
    name: local.name,
    containerRoot: local.containerRoot,
  });
});

afterAll(async () => {
  for (const id of created) await local.destroy(id).catch(() => undefined);
  await host.close();
  await rm(root, { recursive: true, force: true });
});

function contract(name: string, provider: () => WorkspaceProvider) {
  describe(`${name} provider contract`, () => {
    const id = randomUUID();
    const run = (
      argv: string[],
      extra: { timeoutMs?: number; stdin?: string; signal?: AbortSignal; cwd?: string } = {},
    ) =>
      provider().execute(id, {
        argv,
        timeoutMs: extra.timeoutMs ?? 15_000,
        maxOutputBytes: 8_192,
        ...(extra.stdin === undefined ? {} : { stdin: extra.stdin }),
        ...(extra.signal ? { signal: extra.signal } : {}),
        ...(extra.cwd ? { cwd: extra.cwd } : {}),
      });

    beforeAll(async () => {
      created.push(id);
      const result = await provider().create({
        workspaceId: id,
        projectId: randomUUID(),
        limits: LIMITS,
      });
      expect(result.workspaceId).toBe(id);
    });

    it("runs commands with exit codes, stdin, and bounded output", async () => {
      const ok = await run(["node", "-e", "process.stdin.pipe(process.stdout)"], {
        stdin: "héllo",
      });
      expect(ok).toMatchObject({ exitCode: 0, stdout: "héllo", timedOut: false, cancelled: false });
      expect((await run(["node", "-e", "process.exit(7)"])).exitCode).toBe(7);
      const big = await run(["node", "-e", "process.stdout.write('x'.repeat(100000))"]);
      expect(big.stdoutTruncated).toBe(true);
    });

    it("keeps the isolation baseline", async () => {
      expect((await run(["id", "-u"])).stdout.trim()).toBe("10001");
      const net = await run([
        "node",
        "-e",
        "require('net').connect(443,'1.1.1.1').on('error',e=>{console.log(e.code);process.exit(3)})",
      ]);
      expect(net.exitCode).toBe(3);
    });

    it("refuses working directories outside the workspace", async () => {
      await expect(run(["ls"], { cwd: "/etc" })).rejects.toMatchObject({ code: "invalid_input" });
    });

    it("times out and cancels commands", async () => {
      const slow = await run(["sleep", "30"], { timeoutMs: 1_000 });
      expect(slow.timedOut).toBe(true);
      const controller = new AbortController();
      const pending = run(["sleep", "30"], { signal: controller.signal, timeoutMs: 20_000 });
      setTimeout(() => {
        controller.abort();
      }, 500);
      const started = Date.now();
      const outcome = await pending.then(
        (result) => (result.cancelled ? "cancelled" : "finished"),
        (error: unknown) =>
          (error as { code?: string }).code === "cancelled" ? "cancelled" : "error",
      );
      expect(outcome).toBe("cancelled");
      expect(Date.now() - started).toBeLessThan(10_000);
      // The cancelled process is gone.
      const ps = await run(["sh", "-c", "ps -o args | grep -c '^sleep 30' || true"]);
      expect(ps.stdout.trim()).toBe("0");
    });

    it("starts and kills background processes", async () => {
      await provider().startBackground(id, {
        argv: [
          "node",
          "-e",
          "require('http').createServer((q,s)=>s.end('up')).listen(4173,'127.0.0.1')",
        ],
        cwd: "/workspace",
        pidFile: "/tmp/contract.pid",
        logFile: "/tmp/contract.log",
      });
      let body = "";
      for (let i = 0; i < 30 && body !== "up"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        body = (
          await run([
            "node",
            "-e",
            "fetch('http://127.0.0.1:4173').then(r=>r.text()).then(t=>process.stdout.write(t),()=>{})",
          ])
        ).stdout;
      }
      expect(body).toBe("up");
      await provider().killProcesses(id);
      const after = await run([
        "node",
        "-e",
        "fetch('http://127.0.0.1:4173').then(()=>process.exit(0),()=>process.exit(4))",
      ]);
      expect(after.exitCode).toBe(4);
    });

    it("reports status, lists managed workspaces, and cleans up in order", async () => {
      expect((await provider().getStatus(id, { measureDisk: true })).state).toBe("running");
      expect(await provider().listManaged()).toContain(id);
      await expect(provider().purgeFiles(id)).rejects.toMatchObject({ code: "invalid_input" });
      await provider().destroy(id);
      expect((await provider().getStatus(id)).state).toBe("missing");
      expect(await provider().purgeFiles(id)).toBe(true);
    });
  });
}

contract("local", () => local);
contract("remote", () => remote);

describe("workspace host authentication", () => {
  const post = async (pathName: string, body: string, headers: Record<string, string>) =>
    fetch(`http://127.0.0.1:${String(host.port)}${pathName}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  const signed = (
    body: string,
    overrides: { secret?: string; timestamp?: string; nonce?: string } = {},
  ) => {
    const timestamp = overrides.timestamp ?? String(Date.now());
    const nonce = overrides.nonce ?? randomBytes(16).toString("hex");
    const hash = createHash("sha256").update(body).digest("hex");
    const signature = createHmac("sha256", overrides.secret ?? SECRET)
      .update(`POST\n/v1/listManaged\n${timestamp}\n${nonce}\n${hash}`)
      .digest("hex");
    return {
      "x-atlas-timestamp": timestamp,
      "x-atlas-nonce": nonce,
      "x-atlas-signature": signature,
    };
  };

  it("accepts a correctly signed request once, and refuses replays", async () => {
    const headers = signed("{}");
    expect((await post("/v1/listManaged", "{}", headers)).status).toBe(200);
    expect((await post("/v1/listManaged", "{}", headers)).status).toBe(401);
  });

  it("refuses unsigned, wrongly signed, stale, and tampered requests", async () => {
    expect((await post("/v1/listManaged", "{}", {})).status).toBe(401);
    expect(
      (await post("/v1/listManaged", "{}", signed("{}", { secret: "y".repeat(64) }))).status,
    ).toBe(401);
    expect(
      (
        await post(
          "/v1/listManaged",
          "{}",
          signed("{}", { timestamp: String(Date.now() - 120_000) }),
        )
      ).status,
    ).toBe(401);
    expect((await post("/v1/listManaged", '{"x":1}', signed("{}"))).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${String(host.port)}/health`)).status).toBe(200);
  });

  it("refuses short secrets", () => {
    expect(() => new RemoteWorkspaceProvider({ url: "http://x", secret: "short" })).toThrow(
      /at least/,
    );
    expect(() => new WorkspaceHost({ provider: local, secret: "short", port: 0 })).toThrow(
      /at least/,
    );
  });
});
