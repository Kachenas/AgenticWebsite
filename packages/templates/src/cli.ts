#!/usr/bin/env node
// Template maintenance CLI (ADR-015).
//
//   pnpm templates list                       catalog with availability in the workspace image
//   pnpm templates verify [--write]           recompute content hashes (--write pins them)
//   pnpm templates scaffold <id> <dir> [--name <project name>]
//
// `scaffold` writes the same files Atlas writes into a workspace, for local inspection.

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { LOCAL_WORKSPACE_ENVIRONMENT, TemplateCatalog } from "./catalog.js";
import { renderScaffold } from "./scaffold.js";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const [command, ...rest] = args;

function option(name: string): string | undefined {
  const index = rest.indexOf(name);
  return index === -1 ? undefined : rest[index + 1];
}

async function main(): Promise<number> {
  const catalog = await TemplateCatalog.load();
  switch (command) {
    case "list": {
      for (const summary of catalog.summaries(LOCAL_WORKSPACE_ENVIRONMENT)) {
        const state = summary.selectable
          ? "selectable"
          : `${summary.status}${summary.availability.available ? "" : `, unavailable: ${summary.availability.reasons.join("; ")}`}`;
        process.stdout.write(`${summary.id}@${summary.version}  ${summary.name}  (${state})\n`);
      }
      return 0;
    }
    case "verify": {
      const write = rest.includes("--write");
      let stale = 0;
      for (const entry of catalog.list()) {
        const { manifest, computedHash } = entry;
        if (manifest.contentHash === computedHash) {
          process.stdout.write(`${manifest.id}: ok (${String(entry.files.length)} files)\n`);
          continue;
        }
        stale++;
        if (write) {
          const file = path.join(catalog.dir, manifest.id, "template.json");
          const json = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
          json["contentHash"] = computedHash;
          await writeFile(file, `${JSON.stringify(json, null, 2)}\n`);
          process.stdout.write(`${manifest.id}: pinned ${computedHash}\n`);
        } else {
          process.stdout.write(
            `${manifest.id}: content changed; pinned ${manifest.contentHash.slice(0, 12)}, actual ${computedHash.slice(0, 12)}. Bump the version if behaviour changed, then run with --write.\n`,
          );
        }
      }
      return stale > 0 && !write ? 1 : 0;
    }
    case "scaffold": {
      const [id, dir] = rest;
      if (!id || !dir)
        throw new Error("usage: scaffold <templateId> <dir> [--name <project name>]");
      const entry = catalog.get(id);
      if (!entry) throw new Error(`unknown template ${id}`);
      const target = path.resolve(dir);
      if (existsSync(target) && (await readdir(target)).length > 0) {
        throw new Error(`${target} is not empty`);
      }
      const rendered = renderScaffold(entry, { projectName: option("--name") ?? "Website" });
      for (const file of rendered.files) {
        const out = path.join(target, file.path);
        await mkdir(path.dirname(out), { recursive: true });
        await writeFile(out, file.content);
      }
      process.stdout.write(
        `Scaffolded ${id}@${rendered.templateVersion} into ${target} (${String(rendered.files.length)} files)\n`,
      );
      return 0;
    }
    default:
      process.stderr.write("usage: templates <list | verify [--write] | scaffold <id> <dir>>\n");
      return 2;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
