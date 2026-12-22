import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createApp } from "../server/app.mjs";
import { validateInquiry } from "../server/contact.mjs";

let server;
let base;
let dataDir;

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "site-api-"));
  server = createApp({ siteRoot: path.join(dataDir, "missing-site"), dataDir });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dataDir, { recursive: true, force: true });
});

const post = (body, type = "application/json") =>
  fetch(`${base}/api/contact`, { method: "POST", headers: { "content-type": type }, body });

test("validateInquiry accepts a complete inquiry and rejects bad fields", () => {
  assert.equal(validateInquiry({ name: "Ana", email: "ana@example.com", message: "Hi" }).ok, true);
  const bad = validateInquiry({ name: "", email: "nope", message: "x".repeat(6000) });
  assert.deepEqual(Object.keys(bad.errors).sort(), ["email", "message", "name"]);
});

test("health endpoint", async () => {
  const response = await fetch(`${base}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("valid inquiry is stored", async () => {
  const response = await post(
    JSON.stringify({ name: "Ana", email: "ana@example.com", message: "Hello" }),
  );
  assert.equal(response.status, 202);
  const stored = (await readFile(path.join(dataDir, "inquiries.jsonl"), "utf8")).trim().split("\n");
  assert.equal(JSON.parse(stored.at(-1)).email, "ana@example.com");
});

test("invalid inquiries are rejected with field errors", async () => {
  const response = await post(JSON.stringify({ name: "Ana" }));
  assert.equal(response.status, 400);
  assert.ok((await response.json()).errors.email);
  assert.equal((await post("not json")).status, 400);
  assert.equal((await post("{}", "text/plain")).status, 415);
  assert.equal((await post(JSON.stringify({ message: "x".repeat(20_000) }))).status, 413);
});

test("unknown API routes are 404 and the site falls back safely", async () => {
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  assert.equal((await fetch(`${base}/../../etc/passwd`)).status, 404);
});
