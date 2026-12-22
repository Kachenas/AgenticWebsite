import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LocalPreviewServer } from "./preview-server.js";

let dir: string;
let server: LocalPreviewServer;

/** GET with an explicit Host header (*.localhost resolution is the browser's job). */
function get(host: string, pathname: string) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>(
    (resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: server.port, path: pathname, headers: { host } },
        (res) => {
          let body = "";
          res.on("data", (chunk: Buffer) => (body += chunk.toString()));
          res.on("end", () => {
            resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
          });
        },
      );
      req.on("error", reject);
      req.end();
    },
  );
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "atlas-previews-"));
  server = new LocalPreviewServer({ rootDir: dir, port: 0 });
  await server.start();
});

afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

describe("LocalPreviewServer", () => {
  it("serves each preview on its own origin with restrictive headers", async () => {
    const url = await server.publish("d1", [
      { path: "index.html", content: Buffer.from("<h1>Home</h1>") },
      { path: "assets/app.js", content: Buffer.from("export {}") },
      { path: "404.html", content: Buffer.from("missing") },
      { path: "../escape.html", content: Buffer.from("x") },
      { path: "/abs.html", content: Buffer.from("x") },
    ]);
    const host = new URL(url).host;
    expect(host).toMatch(/^p-[0-9a-f]{32}\.localhost:\d+$/);

    const home = await get(host, "/");
    expect(home).toMatchObject({ status: 200, body: "<h1>Home</h1>" });
    expect(home.headers["content-security-policy"]).toMatch(/default-src 'self'/);
    expect(home.headers["x-content-type-options"]).toBe("nosniff");
    expect((await get(host, "/assets/app.js")).headers["content-type"]).toMatch(/javascript/);
    expect(await get(host, "/nope")).toMatchObject({ status: 404, body: "missing" });
    expect((await get(host, "/%2e%2e/escape.html")).status).toBe(404);
    expect(await server.tokens()).toHaveLength(1);
  });

  it("refuses unknown hosts (DNS rebinding) and other previews' tokens", async () => {
    expect((await get("localhost", "/")).status).toBe(421);
    expect((await get("evil.example", "/")).status).toBe(421);
    expect((await get(`p-${"0".repeat(32)}.localhost`, "/")).status).toBe(404);
  });
});
