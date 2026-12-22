import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { TemplateManifest } from "@atlas/contracts";

/**
 * Resolution of a template's base file set: its layers in order, then its own `files/`. Later
 * sources replace earlier files at the same path. Everything is text (workspace file writes are
 * text-only), sorted by path, and read without following symlinks, so the result is reproducible.
 */

export interface TemplateFile {
  /** POSIX path relative to the project root. */
  path: string;
  content: Buffer;
}

export class TemplateError extends Error {
  override readonly name = "TemplateError";
}

const IGNORED = new Set([".DS_Store", "node_modules", "dist"]);
export const MAX_TEMPLATE_FILE_BYTES = 1024 * 1024;
export const LOCK_PATH = ".atlas/template.lock.json";

async function walk(root: string, relative = ""): Promise<string[]> {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) continue;
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isSymbolicLink()) throw new TemplateError(`template file ${child} is a symlink`);
    if (entry.isDirectory()) files.push(...(await walk(root, child)));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

async function readSource(dir: string, into: string | undefined): Promise<TemplateFile[]> {
  const files: TemplateFile[] = [];
  for (const relative of await walk(dir)) {
    const content = await readFile(path.join(dir, relative));
    if (content.length > MAX_TEMPLATE_FILE_BYTES) {
      throw new TemplateError(
        `template file ${relative} exceeds ${String(MAX_TEMPLATE_FILE_BYTES)} bytes`,
      );
    }
    if (content.includes(0)) throw new TemplateError(`template file ${relative} is binary`);
    const target = into ? path.posix.join(into, relative) : relative;
    if (target === LOCK_PATH || target.startsWith(".git/") || target === ".git") {
      throw new TemplateError(`template file ${target} uses a reserved path`);
    }
    files.push({ path: target, content });
  }
  return files;
}

export async function resolveTemplateFiles(
  templatesDir: string,
  manifest: TemplateManifest,
): Promise<TemplateFile[]> {
  const byPath = new Map<string, TemplateFile>();
  for (const layer of manifest.layers) {
    for (const file of await readSource(
      path.join(templatesDir, "_layers", layer.name),
      layer.into,
    )) {
      byPath.set(file.path, file);
    }
  }
  const own = path.join(templatesDir, manifest.id, "files");
  for (const file of await readSource(own, undefined)) byPath.set(file.path, file);
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** sha256 over the sorted (path, content digest) list. */
export function contentHashOf(files: readonly TemplateFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`${file.path}\0${createHash("sha256").update(file.content).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

/** Git's object id for a blob (SHA-1 of `blob <size>\0<content>`), computed without git. */
export function gitBlobId(content: Buffer | string): string {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  return createHash("sha1")
    .update(`blob ${String(bytes.length)}\0`)
    .update(bytes)
    .digest("hex");
}

/** Minimal glob matching for customization paths: `**` spans directories, `*` does not. */
export function matchesGlob(pattern: string, candidate: string): boolean {
  let source = "^";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern.charAt(i);
    if (char === "*" && pattern.charAt(i + 1) === "*") {
      const slash = pattern.charAt(i + 2) === "/";
      source += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else source += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${source}$`).test(candidate);
}

export function isCustomizable(manifest: TemplateManifest, filePath: string): boolean {
  return manifest.customization.paths.some((pattern) => matchesGlob(pattern, filePath));
}
