// Build the site into `dist/` (or `--out <dir>`). No dependencies and no network: the Vue runtime
// is vendored in src/vendor. The output is deterministic: the same sources give the same files.

import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { contentAssets, loadContent, validateContent } from "./lib/content.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outFlag = process.argv.indexOf("--out");
const out = path.resolve(root, outFlag === -1 ? "dist" : (process.argv[outFlag + 1] ?? "dist"));

const escapeHtml = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const escapeXml = escapeHtml;

const content = await loadContent(path.join(root, "src/content/site.json"));
const problems = validateContent(content);
for (const src of contentAssets(content)) {
  if (!existsSync(path.join(root, "public", src)))
    problems.push(`asset ${src} is missing from public/`);
}
if (problems.length > 0) {
  process.stderr.write(`Content is invalid:\n${problems.map((p) => `- ${p}`).join("\n")}\n`);
  process.exit(1);
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(path.join(root, "public"), out, { recursive: true });
const srcDir = path.join(root, "src");
await cp(srcDir, path.join(out, "assets"), {
  recursive: true,
  // Content is validated and emitted as assets/content.js below, not copied raw.
  filter: (source) => path.relative(srcDir, source).split(path.sep)[0] !== "content",
});
await writeFile(
  path.join(out, "assets/content.js"),
  `export default ${JSON.stringify(content, null, 2)};\n`,
);

const { site } = content;
const canonical = site.url.replace(/\/?$/, "/");
const values = {
  LANG: site.language,
  TITLE: `${site.name} — ${site.tagline}`,
  DESCRIPTION: site.description,
  NAME: site.name,
  CANONICAL: canonical,
};
const fill = (html) =>
  html.replace(/%([A-Z]+)%/g, (match, key) => (key in values ? escapeHtml(values[key]) : match));

await writeFile(
  path.join(out, "index.html"),
  fill(await readFile(path.join(root, "index.html"), "utf8")),
);
await writeFile(
  path.join(out, "404.html"),
  fill(await readFile(path.join(root, "404.html"), "utf8")),
);
await writeFile(
  path.join(out, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${escapeXml(canonical)}</loc></url>\n</urlset>\n`,
);
await writeFile(
  path.join(out, "robots.txt"),
  `User-agent: *\nAllow: /\nSitemap: ${canonical}sitemap.xml\n`,
);

process.stdout.write(`Built ${path.relative(root, out) || "."}\n`);
