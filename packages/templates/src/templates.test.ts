import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  LOCAL_WORKSPACE_ENVIRONMENT,
  TemplateCatalog,
  templateAvailability,
  templateOptions,
} from "./catalog.js";
import { LOCK_PATH, gitBlobId, matchesGlob } from "./files.js";
import { classifyFiles, parseLsTree, renderScaffold, seedProjectName } from "./scaffold.js";
import { createTar, createTarGz } from "./tar.js";

let catalog: TemplateCatalog;
let scratch: string;

beforeAll(async () => {
  catalog = await TemplateCatalog.load();
  scratch = await mkdtemp(path.join(tmpdir(), "atlas-templates-"));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function entry(id: string) {
  const found = catalog.get(id);
  if (!found) throw new Error(`missing template ${id}`);
  return found;
}

describe("catalog", () => {
  it("loads the three templates with valid manifests", () => {
    expect(catalog.list().map((e) => e.manifest.id)).toEqual([
      "vue-laravel",
      "vue-marketing",
      "vue-node",
    ]);
  });

  it("pins every template's content hash (run `pnpm templates verify --write` after edits)", () => {
    for (const { manifest, computedHash } of catalog.list()) {
      expect(computedHash, manifest.id).toBe(manifest.contentHash);
    }
  });

  it("offers only approved templates the workspace can build", () => {
    expect(catalog.selectable(LOCAL_WORKSPACE_ENVIRONMENT).map((e) => e.manifest.id)).toEqual([
      "vue-marketing",
      "vue-node",
    ]);
    const laravel = catalog.summary("vue-laravel", LOCAL_WORKSPACE_ENVIRONMENT);
    expect(laravel?.selectable).toBe(false);
    expect(laravel?.availability.reasons.join(" ")).toMatch(/php, composer/);
    expect(laravel?.availability.reasons.join(" ")).toMatch(/network/);
  });

  it("reports edited templates and missing toolchains as unavailable", () => {
    const { manifest } = entry("vue-node");
    expect(templateAvailability(manifest, LOCAL_WORKSPACE_ENVIRONMENT, false).reasons).toEqual([
      expect.stringMatching(/pinned content hash/),
    ]);
    expect(templateAvailability(manifest, { toolchains: ["git"], network: false }).available).toBe(
      false,
    );
  });

  it("gives the Project Manager facts, not files", () => {
    const [option] = templateOptions([entry("vue-marketing")]);
    expect(option?.id).toBe("vue-marketing");
    expect(option?.capabilities).toContain("single-page");
    expect(JSON.stringify(option)).not.toContain("createApp");
  });
});

describe("scaffold", () => {
  it("is reproducible: same template and name give identical files and lock", () => {
    const a = renderScaffold(entry("vue-node"), { projectName: "Hotel Luna" });
    const b = renderScaffold(entry("vue-node"), { projectName: "Hotel Luna" });
    expect(a.files.map((f) => [f.path, gitBlobId(f.content)])).toEqual(
      b.files.map((f) => [f.path, gitBlobId(f.content)]),
    );
    const c = renderScaffold(entry("vue-node"), { projectName: "Other" });
    expect(c.lock.files["src/content/site.json"]?.blob).not.toBe(
      a.lock.files["src/content/site.json"]?.blob,
    );
    expect(c.lock.files["src/App.js"]).toEqual(a.lock.files["src/App.js"]);
  });

  it("seeds only customizable files and records roles in the lock", () => {
    const rendered = renderScaffold(entry("vue-marketing"), { projectName: "  Café\nLuna  " });
    const site = rendered.files.find((f) => f.path === "src/content/site.json");
    const content = JSON.parse(site?.content.toString() ?? "{}") as {
      site: { name: string };
      footer: { text: string };
    };
    expect(content.site.name).toBe("Café Luna");
    expect(content.footer.text).toBe("© Café Luna. All rights reserved.");
    expect(rendered.lock.files["src/content/site.json"]?.role).toBe("customizable");
    expect(rendered.lock.files["src/App.js"]?.role).toBe("base");
    expect(rendered.files.at(-1)?.path).toBe(LOCK_PATH);
    expect(seedProjectName("x".repeat(500))).toHaveLength(120);
  });

  it("places layers under their target directory", () => {
    const paths = renderScaffold(entry("vue-laravel"), { projectName: "P" }).files.map(
      (f) => f.path,
    );
    expect(paths).toContain("frontend/src/App.js");
    expect(paths).toContain("frontend/src/components/ContactSection.js");
    expect(paths).toContain("backend/routes/api.php");
    expect(paths).not.toContain("src/App.js");
  });

  it("classifies changes against the lock", () => {
    const { lock } = renderScaffold(entry("vue-marketing"), { projectName: "P" });
    const tree = new Map(Object.entries(lock.files).map(([file, e]) => [file, e.blob]));
    tree.set("src/App.js", "f".repeat(40));
    tree.set("src/content/site.json", "e".repeat(40));
    tree.delete("404.html");
    tree.set("src/components/PricingSection.js", "d".repeat(40));
    tree.set(LOCK_PATH, "c".repeat(40));
    const result = classifyFiles(lock, tree);
    expect(result.modifiedBase).toEqual(["src/App.js"]);
    expect(result.removedBase).toEqual(["404.html"]);
    expect(result.customized).toEqual(["src/content/site.json"]);
    expect(result.added).toEqual(["src/components/PricingSection.js"]);
  });

  it("parses git ls-tree output", () => {
    const blob = "a".repeat(40);
    const tree = parseLsTree(
      `100644 blob ${blob}\tsrc/a b.js\u0000100644 blob ${blob}\tx.js\u0000`,
    );
    expect([...tree.keys()]).toEqual(["src/a b.js", "x.js"]);
  });

  it("matches customization globs", () => {
    expect(matchesGlob("src/content/**", "src/content/site.json")).toBe(true);
    expect(matchesGlob("src/content/**", "src/contents.json")).toBe(false);
    expect(matchesGlob("public/*.svg", "public/favicon.svg")).toBe(true);
    expect(matchesGlob("public/*.svg", "public/images/hero.svg")).toBe(false);
  });

  it("computes git blob ids like git", () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(gitBlobId("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  // Scaffold each buildable template and run its own build and tests with the local Node.js,
  // as the workspace does: generated sites build and pass their baseline checks.
  it.each(["vue-marketing", "vue-node", "vue-laravel"])(
    "%s scaffold builds and passes its tests",
    async (id) => {
      const dir = path.join(scratch, id);
      for (const file of renderScaffold(entry(id), { projectName: "Test <Site>" }).files) {
        await mkdir(path.dirname(path.join(dir, file.path)), { recursive: true });
        await writeFile(path.join(dir, file.path), file.content);
      }
      const site = id === "vue-laravel" ? path.join(dir, "frontend") : dir;
      execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: site, stdio: "pipe" });
      const output = execFileSync(process.execPath, ["--test", "tests/**/*.test.mjs"], {
        cwd: site,
        stdio: "pipe",
      }).toString();
      expect(output).toMatch(/# fail 0|ℹ fail 0/);
    },
    60_000,
  );
});

describe("tar", () => {
  it("writes deterministic archives that tar can list", async () => {
    const entries = [
      { path: "pkg/README.md", content: "hello\n" },
      { path: `pkg/${"deep/".repeat(30)}file.json`, content: Buffer.from("{}") },
    ];
    expect(createTarGz(entries).equals(createTarGz(entries))).toBe(true);
    const file = path.join(scratch, "out.tar.gz");
    await writeFile(file, createTarGz(entries));
    const listed = execFileSync("tar", ["-tzf", file]).toString().trim().split("\n");
    expect(listed).toEqual(entries.map((e) => e.path));
    expect(gunzipSync(createTarGz(entries)).equals(createTar(entries))).toBe(true);
  });

  it("refuses unsafe and duplicate paths", () => {
    expect(() => createTar([{ path: "../x", content: "" }])).toThrow(/unsafe/);
    expect(() => createTar([{ path: "/x", content: "" }])).toThrow(/unsafe/);
    expect(() =>
      createTar([
        { path: "a", content: "" },
        { path: "a", content: "" },
      ]),
    ).toThrow(/duplicate/);
  });
});
