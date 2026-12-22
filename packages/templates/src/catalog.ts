import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  templateManifestSchema,
  type TemplateAvailability,
  type TemplateEnvironment,
  type TemplateManifest,
  type TemplateSummary,
} from "@atlas/contracts";

import { TemplateError, contentHashOf, resolveTemplateFiles, type TemplateFile } from "./files.js";

/** `templates/` at the repository root (from `src/` or `dist/` of this package). */
export const DEFAULT_TEMPLATES_DIR = fileURLToPath(new URL("../../../templates/", import.meta.url));

/**
 * What the local Docker workspace image provides (packages/workspace/docker/Dockerfile): Node 24
 * with npm and git, and no network. Templates needing more are listed but cannot be selected.
 */
export const LOCAL_WORKSPACE_ENVIRONMENT: TemplateEnvironment = {
  toolchains: ["node", "npm", "git"],
  network: false,
};

export interface CatalogEntry {
  manifest: TemplateManifest;
  files: TemplateFile[];
  /** Hash of the files on disk; differs from `manifest.contentHash` if they were edited. */
  computedHash: string;
}

/** Pure: can `manifest` be built and checked in `environment`? */
export function templateAvailability(
  manifest: TemplateManifest,
  environment: TemplateEnvironment,
  hashMatches = true,
): TemplateAvailability {
  const reasons: string[] = [];
  const missing = manifest.requirements.toolchains.filter(
    (tool) => !environment.toolchains.includes(tool),
  );
  if (missing.length > 0) {
    reasons.push(`The workspace image does not provide ${missing.join(", ")}`);
  }
  if (manifest.requirements.network && !environment.network) {
    reasons.push(
      "Building needs network access to install packages; workspaces have none (installing dependencies requires approval)",
    );
  }
  if (!hashMatches) {
    reasons.push(
      "Template files do not match the pinned content hash (run `pnpm templates verify`)",
    );
  }
  return { available: reasons.length === 0, reasons };
}

export class TemplateCatalog {
  private constructor(
    readonly dir: string,
    private readonly entries: ReadonlyMap<string, CatalogEntry>,
  ) {}

  /** Load and validate every template under `dir` (directories starting with `_` are layers). */
  static async load(dir: string = DEFAULT_TEMPLATES_DIR): Promise<TemplateCatalog> {
    const entries = new Map<string, CatalogEntry>();
    const children = await readdir(dir, { withFileTypes: true });
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!child.isDirectory() || child.name.startsWith("_") || child.name.startsWith(".")) {
        continue;
      }
      const file = path.join(dir, child.name, "template.json");
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        throw new TemplateError(
          `${child.name}/template.json could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const parsed = templateManifestSchema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`);
        throw new TemplateError(`${child.name}/template.json is invalid: ${issues.join("; ")}`);
      }
      const manifest = parsed.data;
      if (manifest.id !== child.name) {
        throw new TemplateError(
          `template id ${manifest.id} does not match its directory ${child.name}`,
        );
      }
      const files = await resolveTemplateFiles(dir, manifest);
      entries.set(manifest.id, { manifest, files, computedHash: contentHashOf(files) });
    }
    return new TemplateCatalog(dir, entries);
  }

  list(): CatalogEntry[] {
    return [...this.entries.values()];
  }

  get(id: string): CatalogEntry | null {
    return this.entries.get(id) ?? null;
  }

  availability(id: string, environment: TemplateEnvironment): TemplateAvailability {
    const entry = this.entries.get(id);
    if (!entry) return { available: false, reasons: ["Unknown template"] };
    return templateAvailability(
      entry.manifest,
      environment,
      entry.computedHash === entry.manifest.contentHash,
    );
  }

  /** Approved and buildable in `environment`: the templates an agent may select. */
  selectable(environment: TemplateEnvironment): CatalogEntry[] {
    return this.list().filter(
      (entry) =>
        entry.manifest.status === "approved" &&
        this.availability(entry.manifest.id, environment).available,
    );
  }

  summary(id: string, environment: TemplateEnvironment): TemplateSummary | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const { manifest } = entry;
    const availability = this.availability(id, environment);
    return {
      id: manifest.id,
      version: manifest.version,
      name: manifest.name,
      description: manifest.description,
      status: manifest.status,
      stack: manifest.stack,
      capabilities: manifest.capabilities,
      suitableFor: manifest.suitableFor,
      notSuitableFor: manifest.notSuitableFor,
      requirements: manifest.requirements,
      customizationPaths: manifest.customization.paths,
      checks: manifest.checks.map((check) => ({ id: check.id, title: check.title })),
      previewInstructions: manifest.previewInstructions,
      knownLimitations: manifest.knownLimitations,
      contentHash: manifest.contentHash,
      fileCount: entry.files.length,
      availability,
      selectable: manifest.status === "approved" && availability.available,
    };
  }

  summaries(environment: TemplateEnvironment): TemplateSummary[] {
    return this.list().flatMap((entry) => this.summary(entry.manifest.id, environment) ?? []);
  }
}

/** The facts about a template the Project Manager needs to choose one (no file contents). */
export interface TemplateOption {
  id: string;
  name: string;
  description: string;
  stack: { frontend: string; backend: string | null };
  capabilities: string[];
  suitableFor: string[];
  notSuitableFor: string[];
}

export function templateOptions(entries: readonly CatalogEntry[]): TemplateOption[] {
  return entries.map(({ manifest }) => ({
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    stack: manifest.stack,
    capabilities: manifest.capabilities,
    suitableFor: manifest.suitableFor,
    notSuitableFor: manifest.notSuitableFor,
  }));
}
