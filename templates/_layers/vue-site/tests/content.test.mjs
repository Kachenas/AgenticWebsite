import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadContent, validateContent } from "../scripts/lib/content.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("site content is valid", async () => {
  const content = await loadContent(path.join(root, "src/content/site.json"));
  assert.deepEqual(validateContent(content), []);
});

test("validation reports broken navigation and missing alt text", async () => {
  const content = await loadContent(path.join(root, "src/content/site.json"));
  content.navigation.push({ label: "Missing", target: "nowhere" });
  content.hero.image.alt = "";
  const problems = validateContent(content);
  assert.ok(problems.some((p) => p.includes('"nowhere" is not a section id')));
  assert.ok(problems.some((p) => p.includes("hero.image.alt is required")));
});

test("every section type has a component", async () => {
  const { SECTION_COMPONENTS } = await import("../src/App.js");
  const content = await loadContent(path.join(root, "src/content/site.json"));
  for (const section of content.sections) {
    assert.ok(SECTION_COMPONENTS[section.type], `no component for ${section.type}`);
  }
});
