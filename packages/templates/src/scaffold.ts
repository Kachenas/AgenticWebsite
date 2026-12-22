import { templateLockSchema, type TemplateLock, type TemplateManifest } from "@atlas/contracts";

import type { CatalogEntry } from "./catalog.js";
import { LOCK_PATH, TemplateError, gitBlobId, isCustomizable, type TemplateFile } from "./files.js";

/**
 * Reproducible scaffolds (ADR-015): a scaffold is a pure function of the template's files and the
 * scaffold parameters. Base files are written byte-for-byte; customizable files get their seeds;
 * `.atlas/template.lock.json` records every file's git blob id and role, so later changes can be
 * classified as customization (expected) or divergence from the base template.
 */

export interface ScaffoldParams {
  projectName: string;
}

export interface RenderedScaffold {
  templateId: string;
  templateVersion: string;
  contentHash: string;
  files: TemplateFile[];
  lock: TemplateLock;
}

const MAX_NAME_LENGTH = 120;

function setPointer(target: unknown, pointer: string, value: string, file: string): void {
  const keys = pointer.slice(1).split("/");
  let node: unknown = target;
  for (const key of keys.slice(0, -1)) {
    if (typeof node !== "object" || node === null || !(key in node)) {
      throw new TemplateError(`seed ${pointer} does not exist in ${file}`);
    }
    node = (node as Record<string, unknown>)[key];
  }
  const last = keys.at(-1) ?? "";
  if (typeof node !== "object" || node === null || !(last in node)) {
    throw new TemplateError(`seed ${pointer} does not exist in ${file}`);
  }
  (node as Record<string, unknown>)[last] = value;
}

/** Normalise the project name used in seeds: single-line, trimmed, bounded. */
export function seedProjectName(name: string): string {
  const clean = name
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (clean === "" ? "Website" : clean).slice(0, MAX_NAME_LENGTH);
}

function applySeeds(manifest: TemplateManifest, files: TemplateFile[], params: ScaffoldParams) {
  const projectName = seedProjectName(params.projectName);
  const byFile = new Map<string, { pointer: string; value: string }[]>();
  for (const seed of manifest.customization.seeds) {
    if (!isCustomizable(manifest, seed.file)) {
      throw new TemplateError(`seed file ${seed.file} is not a customizable path`);
    }
    byFile.set(seed.file, [...(byFile.get(seed.file) ?? []), seed]);
  }
  return files.map((file) => {
    const seeds = byFile.get(file.path);
    if (!seeds) return file;
    const json: unknown = JSON.parse(file.content.toString("utf8"));
    for (const seed of seeds) {
      setPointer(
        json,
        seed.pointer,
        seed.value.replaceAll("{projectName}", projectName),
        file.path,
      );
    }
    return { path: file.path, content: Buffer.from(`${JSON.stringify(json, null, 2)}\n`) };
  });
}

export function renderScaffold(entry: CatalogEntry, params: ScaffoldParams): RenderedScaffold {
  const { manifest } = entry;
  for (const seed of manifest.customization.seeds) {
    if (!entry.files.some((file) => file.path === seed.file)) {
      throw new TemplateError(`seed file ${seed.file} is not part of template ${manifest.id}`);
    }
  }
  const files = applySeeds(manifest, entry.files, params);
  const lock: TemplateLock = templateLockSchema.parse({
    schemaVersion: 1,
    templateId: manifest.id,
    templateVersion: manifest.version,
    contentHash: manifest.contentHash,
    files: Object.fromEntries(
      files.map((file) => [
        file.path,
        {
          blob: gitBlobId(file.content),
          role: isCustomizable(manifest, file.path) ? "customizable" : "base",
        },
      ]),
    ),
  });
  const lockFile: TemplateFile = {
    path: LOCK_PATH,
    content: Buffer.from(`${JSON.stringify(lock, null, 2)}\n`),
  };
  return {
    templateId: manifest.id,
    templateVersion: manifest.version,
    contentHash: manifest.contentHash,
    files: [...files, lockFile],
    lock,
  };
}

export interface FileClassification {
  base: number;
  modifiedBase: string[];
  removedBase: string[];
  customized: string[];
  added: string[];
}

/**
 * Compare a repository tree (path → git blob id, e.g. from `git ls-tree -r`) with the lock.
 * Base files that changed are divergence from the template; customizable files that changed are
 * the project's own work.
 */
export function classifyFiles(
  lock: TemplateLock,
  tree: ReadonlyMap<string, string>,
): FileClassification {
  const result: FileClassification = {
    base: 0,
    modifiedBase: [],
    removedBase: [],
    customized: [],
    added: [],
  };
  for (const [file, entry] of Object.entries(lock.files)) {
    const blob = tree.get(file);
    if (entry.role === "base") {
      result.base++;
      if (blob === undefined) result.removedBase.push(file);
      else if (blob !== entry.blob) result.modifiedBase.push(file);
    } else if (blob !== entry.blob) {
      result.customized.push(file);
    }
  }
  for (const file of tree.keys()) {
    if (file !== LOCK_PATH && !(file in lock.files)) result.added.push(file);
  }
  for (const list of [result.modifiedBase, result.removedBase, result.customized, result.added]) {
    list.sort();
  }
  return result;
}

/** Parse `git ls-tree -r -z <ref>` output (NUL- or newline-separated) into path → blob id. */
export function parseLsTree(output: string): Map<string, string> {
  const tree = new Map<string, string>();
  for (const line of output.split(/[\n\0]/)) {
    const match = /^\d{6} blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (match?.[1] && match[2]) tree.set(match[2], match[1]);
  }
  return tree;
}
