import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// Baseline checks on the built output: document metadata, accessibility basics, no external
// scripts, and no broken local references.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let out;
let html;

before(async () => {
  out = await mkdtemp(path.join(tmpdir(), "site-build-"));
  execFileSync(process.execPath, [path.join(root, "scripts/build.mjs"), "--out", out], {
    stdio: "pipe",
  });
  html = await readFile(path.join(out, "index.html"), "utf8");
});

after(async () => {
  await rm(out, { recursive: true, force: true });
});

test("index.html has language, title, description, and viewport", () => {
  assert.match(html, /<html lang="[a-z]{2,3}(-[A-Za-z0-9]+)*">/);
  assert.match(html, /<title>[^<%]+<\/title>/);
  assert.match(html, /<meta name="description" content="[^"%]+"/);
  assert.match(html, /<meta name="viewport"/);
  assert.doesNotMatch(html, /%[A-Z]+%/, "unfilled placeholder");
});

test("no external scripts or styles", () => {
  assert.doesNotMatch(html, /<script[^>]+src="(https?:)?\/\//);
  assert.doesNotMatch(html, /<link[^>]+href="(https?:)?\/\/[^"]+"[^>]*rel="stylesheet"/);
});

test("every local reference in index.html exists", () => {
  const refs = [...html.matchAll(/(?:src|href)="(\/[^"#?]*)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    if (ref === "/") continue;
    assert.ok(existsSync(path.join(out, ref)), `missing ${ref}`);
  }
});

test("module imports resolve inside the build", async () => {
  const pending = ["assets/main.js"];
  const seen = new Set();
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(path.join(out, file), "utf8");
    for (const match of source.matchAll(/(?:import|export)[^"']*from\s*["'](\.[^"']+)["']/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      assert.ok(existsSync(path.join(out, target)), `${file} imports missing ${match[1]}`);
      if (!target.includes("/vendor/")) pending.push(target);
    }
  }
  assert.ok(seen.has("assets/content.js"));
});

test("sitemap, robots, and 404 page are generated", async () => {
  assert.match(
    await readFile(path.join(out, "sitemap.xml"), "utf8"),
    /<loc>https?:\/\/[^<]+<\/loc>/,
  );
  assert.match(await readFile(path.join(out, "robots.txt"), "utf8"), /Sitemap: /);
  assert.ok(existsSync(path.join(out, "404.html")));
});
