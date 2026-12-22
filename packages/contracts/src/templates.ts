import { z } from "zod";

import { previewSpecSchema } from "./qa.js";

/**
 * Website factory: templates, scaffolds, and deliveries (Phase 10, ADR-015).
 */

// ------------------------------------------------------------------ template manifests

export const TEMPLATE_ID_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
export const templateIdSchema = z.string().regex(TEMPLATE_ID_PATTERN);

/** Toolchains a template needs to build and check. The workspace image declares what it has. */
export const TOOLCHAINS = ["node", "npm", "git", "php", "composer"] as const;
export const toolchainSchema = z.enum(TOOLCHAINS);
export type Toolchain = z.infer<typeof toolchainSchema>;

/** What a template can deliver; matched against requirements when one is selected. */
export const TEMPLATE_CAPABILITIES = [
  "single-page",
  "responsive",
  "seo-basics",
  "accessibility-basics",
  "content-editing-in-repo",
  "contact-form",
  "server-api",
  "database",
] as const;
export const templateCapabilitySchema = z.enum(TEMPLATE_CAPABILITIES);
export type TemplateCapability = z.infer<typeof templateCapabilitySchema>;

/**
 * - `approved`: reviewed and selectable when the environment can build it.
 * - `experimental`: present for review; never selected by an agent.
 * - `deprecated`: kept for existing projects; never selected for new ones.
 */
export const TEMPLATE_STATUSES = ["approved", "experimental", "deprecated"] as const;
export const templateStatusSchema = z.enum(TEMPLATE_STATUSES);
export type TemplateStatus = z.infer<typeof templateStatusSchema>;

const relativePathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/*-]+$/, "must be a relative path");

/** A baseline check: an argv run in the scaffolded project (never through a shell). */
export const templateCheckSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  title: z.string().min(1).max(120),
  argv: z.array(z.string().min(1).max(200)).min(1).max(16),
  /** Working directory relative to the project root. */
  cwd: relativePathSchema.optional(),
  requires: z.array(toolchainSchema).default([]),
  timeoutSeconds: z.number().int().min(1).max(600).default(120),
});
export type TemplateCheck = z.infer<typeof templateCheckSchema>;

export const templateLayerSchema = z.strictObject({
  /** Directory under `templates/_layers/`. */
  name: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
  /** Sub-directory of the project the layer is placed in; the root when omitted. */
  into: relativePathSchema.optional(),
});

export const templateManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: templateIdSchema,
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  name: z.string().min(1).max(80),
  description: z.string().min(1).max(600),
  status: templateStatusSchema,
  stack: z.strictObject({
    frontend: z.string().min(1).max(80),
    backend: z.string().min(1).max(80).nullable(),
  }),
  capabilities: z.array(templateCapabilitySchema).min(1),
  suitableFor: z.array(z.string().min(1).max(200)).min(1),
  notSuitableFor: z.array(z.string().min(1).max(200)),
  requirements: z.strictObject({
    toolchains: z.array(toolchainSchema).min(1),
    /** True when building needs network access (e.g. installing packages). */
    network: z.boolean(),
  }),
  /** Shared layers applied first, in order; the template's own `files/` is applied last. */
  layers: z.array(templateLayerSchema),
  customization: z.strictObject({
    /** Project-specific files (globs). Everything else is base template code. */
    paths: z.array(relativePathSchema).min(1),
    guide: z.string().min(1).max(2_000),
    /**
     * Values written into customizable JSON files at scaffold time (`{projectName}` is replaced),
     * so the same template and project name always give the same scaffold.
     */
    seeds: z
      .array(
        z.strictObject({
          file: relativePathSchema,
          /** JSON pointer, e.g. `/site/name`. */
          pointer: z.string().regex(/^(\/[A-Za-z0-9_-]+)+$/),
          value: z.string().min(1).max(300),
        }),
      )
      .default([]),
  }),
  checks: z.array(templateCheckSchema).min(1),
  /** Directory holding the built static site after the checks (for local previews). */
  buildOutput: relativePathSchema.nullable(),
  preview: previewSpecSchema,
  previewInstructions: z.array(z.string().min(1).max(300)).min(1),
  knownLimitations: z.array(z.string().min(1).max(400)),
  /** sha256 of the resolved base file set (`pnpm templates verify` recomputes it). */
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type TemplateManifest = z.infer<typeof templateManifestSchema>;

/** What a workspace environment provides, for compatibility checks. */
export const templateEnvironmentSchema = z.strictObject({
  toolchains: z.array(toolchainSchema),
  network: z.boolean(),
});
export type TemplateEnvironment = z.infer<typeof templateEnvironmentSchema>;

export const templateAvailabilitySchema = z.strictObject({
  available: z.boolean(),
  /** Why the template cannot be built here (empty when available). */
  reasons: z.array(z.string()),
});
export type TemplateAvailability = z.infer<typeof templateAvailabilitySchema>;

/** `GET /templates` item. */
export const templateSummarySchema = z.strictObject({
  id: templateIdSchema,
  version: z.string(),
  name: z.string(),
  description: z.string(),
  status: templateStatusSchema,
  stack: templateManifestSchema.shape.stack,
  capabilities: z.array(templateCapabilitySchema),
  suitableFor: z.array(z.string()),
  notSuitableFor: z.array(z.string()),
  requirements: templateManifestSchema.shape.requirements,
  customizationPaths: z.array(z.string()),
  checks: z.array(z.strictObject({ id: z.string(), title: z.string() })),
  previewInstructions: z.array(z.string()),
  knownLimitations: z.array(z.string()),
  contentHash: z.string(),
  fileCount: z.number().int().nonnegative(),
  availability: templateAvailabilitySchema,
  /** Approved and available: an agent may select it. */
  selectable: z.boolean(),
});
export type TemplateSummary = z.infer<typeof templateSummarySchema>;

export const templateIdParamsSchema = z.strictObject({ templateId: templateIdSchema });

// ------------------------------------------------------------------ scaffolds

/** `.atlas/template.lock.json` written into every scaffolded repository. */
export const templateLockSchema = z.strictObject({
  schemaVersion: z.literal(1),
  templateId: templateIdSchema,
  templateVersion: z.string(),
  contentHash: z.string(),
  /** Base (`base`) and project-specific (`customizable`) files with their git blob ids. */
  files: z.record(
    z.string(),
    z.strictObject({
      blob: z.string().regex(/^[0-9a-f]{40}$/),
      role: z.enum(["base", "customizable"]),
    }),
  ),
});
export type TemplateLock = z.infer<typeof templateLockSchema>;

export const CHECK_STATUSES = ["passed", "failed", "not_run"] as const;
export const checkStatusSchema = z.enum(CHECK_STATUSES);

export const checkResultSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  status: checkStatusSchema,
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  /** Last lines of output (sandbox output, bounded). */
  outputExcerpt: z.string(),
  /** Why the check did not run, when `not_run`. */
  reason: z.string().nullable(),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

export const scaffoldRecordSchema = z.strictObject({
  templateId: templateIdSchema,
  templateVersion: z.string(),
  contentHash: z.string(),
  /** Scaffold commit on `main`, and its tree (equal for equal inputs: reproducible). */
  commit: z.string(),
  treeHash: z.string(),
  fileCount: z.number().int().nonnegative(),
  scaffoldedAt: z.iso.datetime(),
  /** Baseline checks run on the scaffold, or null when not run. */
  checks: z.array(checkResultSchema).nullable(),
});
export type ScaffoldRecord = z.infer<typeof scaffoldRecordSchema>;

/** `GET /projects/:projectId/template` */
export const projectTemplateSchema = z.strictObject({
  projectId: z.uuid(),
  /** Template from the approved plan, or null when none was selected. */
  selection: z
    .strictObject({
      templateId: templateIdSchema,
      templateVersion: z.string(),
      rationale: z.string(),
      selectedAt: z.iso.datetime(),
    })
    .nullable(),
  template: templateSummarySchema.nullable(),
  workspaceId: z.uuid().nullable(),
  scaffold: scaffoldRecordSchema.nullable(),
});
export type ProjectTemplate = z.infer<typeof projectTemplateSchema>;

/** `POST /projects/:projectId/scaffold` */
export const scaffoldInputSchema = z.strictObject({
  /** Run the template's baseline checks after scaffolding. */
  runChecks: z.boolean().default(true),
});
export type ScaffoldInput = z.infer<typeof scaffoldInputSchema>;

// ------------------------------------------------------------------ deliveries

export const DELIVERY_STATUSES = ["building", "ready", "failed"] as const;
export const deliveryStatusSchema = z.enum(DELIVERY_STATUSES);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

export const deliverySchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid().nullable(),
  workspaceId: z.uuid(),
  branch: z.string(),
  head: z.string().nullable(),
  templateId: z.string().nullable(),
  status: deliveryStatusSchema,
  /** True when every baseline check passed (null until checks ran). */
  checksPassed: z.boolean().nullable(),
  packageArtifactId: z.uuid().nullable(),
  reportDocumentId: z.uuid().nullable(),
  /** Local preview of the built site, when enabled (`LOCAL_PREVIEW_PORT`). */
  previewUrl: z.string().nullable(),
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});
export type Delivery = z.infer<typeof deliverySchema>;

export const deliveryFileStatusSchema = z.strictObject({
  base: z.number().int().nonnegative(),
  /** Base template files changed by the project (divergence from the template). */
  modifiedBase: z.array(z.string()),
  removedBase: z.array(z.string()),
  /** Project-specific files changed from their scaffolded defaults. */
  customized: z.array(z.string()),
  /** Files added by the project. */
  added: z.array(z.string()),
});

/** Stored `delivery_report` document; also `delivery.json` inside the package. */
export const deliveryReportSchema = z.strictObject({
  deliveryId: z.uuid(),
  project: z.strictObject({ id: z.uuid(), name: z.string() }),
  generatedAt: z.iso.datetime(),
  source: z.strictObject({
    branch: z.string(),
    head: z.string(),
    taskId: z.uuid().nullable(),
    fileCount: z.number().int().nonnegative(),
    archiveBytes: z.number().int().nonnegative(),
    archiveSha256: z.string(),
  }),
  template: z
    .strictObject({
      id: z.string(),
      version: z.string(),
      contentHash: z.string(),
      files: deliveryFileStatusSchema,
    })
    .nullable(),
  checks: z.array(checkResultSchema),
  qa: z.strictObject({
    reportDocumentId: z.uuid().nullable(),
    passed: z.boolean().nullable(),
    acceptance: z.array(
      z.strictObject({
        criterion: z.string(),
        result: z.enum(["pass", "fail", "not_run"]),
      }),
    ),
    openDefects: z.number().int().nonnegative(),
  }),
  documents: z.array(
    z.strictObject({ id: z.uuid(), type: z.string(), title: z.string(), path: z.string() }),
  ),
  preview: z.strictObject({
    instructions: z.array(z.string()),
    localUrl: z.string().nullable(),
  }),
  knownLimitations: z.array(z.string()),
  packageContents: z.array(z.string()),
});
export type DeliveryReport = z.infer<typeof deliveryReportSchema>;

/** `POST /projects/:projectId/deliveries` */
export const createDeliveryInputSchema = z.strictObject({
  /** Deliver this task's branch; the project's `main` branch when omitted. */
  taskId: z.uuid().optional(),
});
export type CreateDeliveryInput = z.infer<typeof createDeliveryInputSchema>;

export const deliveryDetailSchema = deliverySchema.extend({
  report: deliveryReportSchema.nullable(),
});
export type DeliveryDetail = z.infer<typeof deliveryDetailSchema>;

export const deliveryIdParamsSchema = z.strictObject({ deliveryId: z.uuid() });
