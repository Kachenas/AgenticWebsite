import { z } from "zod";

import { acceptanceResultSchema } from "./task.js";

/**
 * QA verification and the defect feedback loop (Phase 6, ADR-010).
 *
 * The QA agent writes a test plan in a small, declarative step language; Atlas executes it with
 * Playwright in an isolated browser container. Results come from the browser, never from the
 * agent, so the agent cannot mark a test it did not run as passed.
 */

// ------------------------------------------------------------------ test plan

const text = (max: number) => z.string().min(1).max(max);

/** One way to find an element. Exactly one strategy is used, chosen in this order. */
export const locatorSchema = z
  .strictObject({
    role: z
      .enum([
        "button",
        "link",
        "heading",
        "textbox",
        "checkbox",
        "radio",
        "combobox",
        "listitem",
        "img",
        "navigation",
        "main",
        "form",
        "dialog",
        "tab",
        "region",
        "banner",
        "contentinfo",
      ])
      .optional(),
    /** Accessible name, used with `role`. */
    name: text(200).optional(),
    text: text(200).optional(),
    label: text(200).optional(),
    placeholder: text(200).optional(),
    testId: text(100).optional(),
    css: text(300).optional(),
  })
  .refine(
    (l) =>
      [l.role, l.text, l.label, l.placeholder, l.testId, l.css].filter((v) => v !== undefined)
        .length === 1,
    { error: "Use exactly one of role, text, label, placeholder, testId, css" },
  );
export type Locator = z.infer<typeof locatorSchema>;

/** Same-origin path only: the browser can reach nothing but the preview. */
const pathSchema = z
  .string()
  .max(500)
  .regex(/^\/(?!\/)[^\s\\]*$/, "Use a path on the site, starting with / (no URLs)");

export const testStepSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("goto"), path: pathSchema }),
  z.strictObject({ action: z.literal("click"), target: locatorSchema }),
  z.strictObject({
    action: z.literal("fill"),
    target: locatorSchema,
    value: z.string().max(1_000),
  }),
  z.strictObject({ action: z.literal("press"), target: locatorSchema, key: text(40) }),
  z.strictObject({ action: z.literal("select"), target: locatorSchema, value: text(200) }),
  z.strictObject({ action: z.literal("expectVisible"), target: locatorSchema }),
  z.strictObject({ action: z.literal("expectHidden"), target: locatorSchema }),
  z.strictObject({ action: z.literal("expectText"), target: locatorSchema, text: text(500) }),
  z.strictObject({ action: z.literal("expectTitle"), text: text(300) }),
  z.strictObject({ action: z.literal("expectUrl"), path: pathSchema }),
  z.strictObject({ action: z.literal("expectNoConsoleErrors") }),
  z.strictObject({ action: z.literal("expectNoFailedRequests") }),
  z.strictObject({ action: z.literal("screenshot"), name: z.string().regex(/^[a-z0-9-]{1,40}$/) }),
]);
export type TestStep = z.infer<typeof testStepSchema>;

export const VIEWPORTS = { desktop: [1280, 800], tablet: [820, 1180], mobile: [390, 844] } as const;
export const viewportSchema = z.enum(["desktop", "tablet", "mobile"]);
export type Viewport = z.infer<typeof viewportSchema>;

export const DEFECT_SEVERITIES = ["critical", "major", "minor"] as const;
export const defectSeveritySchema = z.enum(DEFECT_SEVERITIES);
export type DefectSeverity = z.infer<typeof defectSeveritySchema>;

export const testCaseSchema = z.strictObject({
  /** Stable id, e.g. "TC1"; defects are tracked per case key across runs. */
  key: z.string().regex(/^TC[0-9]{1,3}$/),
  title: text(200),
  /** Must equal one of the task's acceptance criteria exactly. */
  criterion: text(2_000),
  viewport: viewportSchema,
  steps: z.array(testStepSchema).min(1).max(40),
  /** Severity of the defect raised if this case fails. */
  severityIfFails: defectSeveritySchema,
});
export type TestCase = z.infer<typeof testCaseSchema>;

export const testPlanSchema = z.strictObject({
  summary: text(2_000),
  cases: z.array(testCaseSchema).min(1).max(50),
  /** What the plan cannot check (e.g. email delivery). */
  limitations: z.array(text(500)).max(20),
});
export type TestPlan = z.infer<typeof testPlanSchema>;

// ------------------------------------------------------------------ results

export const testCaseResultSchema = z.strictObject({
  key: z.string(),
  /** `error`: the case could not run (browser or preview problem), not a product failure. */
  status: z.enum(["passed", "failed", "error"]),
  failedStep: z.number().int().nonnegative().nullable(),
  error: z.string().max(2_000).nullable(),
  durationMs: z.number().int().nonnegative(),
  finalPath: z.string().max(500).nullable(),
  screenshots: z.array(z.strictObject({ name: z.string(), file: z.string() })).max(50),
  trace: z.string().nullable(),
  consoleErrors: z.array(z.string().max(1_000)).max(50),
  failedRequests: z.array(z.string().max(500)).max(50),
});
export type TestCaseResult = z.infer<typeof testCaseResultSchema>;

export const testRunResultSchema = z.strictObject({
  cases: z.array(testCaseResultSchema),
  browser: z.string(),
});
export type TestRunResult = z.infer<typeof testRunResultSchema>;

// ------------------------------------------------------------------ defects

/**
 * - `open`: found by QA, waiting for a fix or for verification.
 * - `verified`: a later QA run passed the case.
 * - `escalated`: the fix-attempt limit was reached; needs a human.
 * - `cancelled`: no longer relevant (e.g. the task was cancelled).
 */
export const DEFECT_STATUSES = ["open", "verified", "escalated", "cancelled"] as const;
export const defectStatusSchema = z.enum(DEFECT_STATUSES);
export type DefectStatus = z.infer<typeof defectStatusSchema>;

export const defectEvidenceSchema = z.strictObject({
  /** Artifact ids of screenshots and the Playwright trace. */
  artifactIds: z.array(z.uuid()),
  consoleErrors: z.array(z.string()),
  failedRequests: z.array(z.string()),
  finalPath: z.string().nullable(),
  reportDocumentId: z.uuid(),
});

export const defectSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  sourceTaskId: z.uuid(),
  defectTaskId: z.uuid(),
  foundByRunId: z.uuid(),
  lastCheckedRunId: z.uuid(),
  testCaseKey: z.string(),
  criterion: z.string(),
  severity: defectSeveritySchema,
  title: z.string(),
  reproductionSteps: z.array(z.string()),
  expected: z.string(),
  actual: z.string(),
  evidence: defectEvidenceSchema,
  status: defectStatusSchema,
  /** Times QA found the defect still present after a fix attempt. */
  fixAttempts: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Defect = z.infer<typeof defectSchema>;

// ------------------------------------------------------------------ QA runs

export const previewSpecSchema = z.discriminatedUnion("kind", [
  /** Serve files from a directory of the task worktree (default: `dist` if built, else `.`). */
  z.strictObject({
    kind: z.literal("static"),
    root: z.string().max(500).optional(),
  }),
  /** `npm run <script>`; the script must listen on 127.0.0.1:`port` (PORT is set). */
  z.strictObject({
    kind: z.literal("script"),
    script: z.string().regex(/^[A-Za-z0-9:_-]{1,64}$/),
    port: z.number().int().min(1_024).max(65_535),
  }),
]);
export type PreviewSpec = z.infer<typeof previewSpecSchema>;

/** Persisted input of a QA run: references only. */
export const qaRunInputSchema = z.strictObject({
  kind: z.literal("qa_verification"),
  taskId: z.uuid(),
  workspaceId: z.uuid(),
  branch: z.string(),
  preview: previewSpecSchema,
  /** Plan reused from an earlier run, or null when the QA agent writes a new one. */
  testPlanDocumentId: z.uuid().nullable(),
  qaLoopId: z.uuid().nullable(),
});
export type QaRunInput = z.infer<typeof qaRunInputSchema>;

/** Stored `qa_report` document. */
export const qaReportSchema = z.strictObject({
  taskId: z.uuid(),
  agentRunId: z.uuid(),
  testPlanDocumentId: z.uuid(),
  branch: z.string(),
  head: z.string(),
  results: z.array(
    testCaseResultSchema.extend({
      artifactIds: z.array(z.uuid()),
    }),
  ),
  acceptanceResults: z.array(acceptanceResultSchema),
  defects: z.strictObject({
    opened: z.array(z.uuid()),
    stillFailing: z.array(z.uuid()),
    verified: z.array(z.uuid()),
  }),
  passed: z.boolean(),
  limitations: z.array(z.string()),
});
export type QaReport = z.infer<typeof qaReportSchema>;

// ------------------------------------------------------------------ feedback loop

/**
 * - `active`: QA → fix → re-verify is in progress.
 * - `passed`: QA passed and the task is completed.
 * - `escalated`: a limit was reached or a step failed; a human must decide.
 * - `cancelled`: stopped by a user.
 */
export const QA_LOOP_STATUSES = ["active", "passed", "escalated", "cancelled"] as const;
export const qaLoopStatusSchema = z.enum(QA_LOOP_STATUSES);
export type QaLoopStatus = z.infer<typeof qaLoopStatusSchema>;

export const qaLoopSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid(),
  status: qaLoopStatusSchema,
  qaRuns: z.number().int().nonnegative(),
  maxQaRuns: z.number().int().positive(),
  maxFixAttempts: z.number().int().positive(),
  escalationReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
});
export type QaLoop = z.infer<typeof qaLoopSchema>;

/** `POST /tasks/:taskId/qa` */
export const startQaInputSchema = z.strictObject({
  /** Run the bounded QA → fix → re-verify loop automatically. */
  autoFix: z.boolean().default(false),
  /** Ask the QA agent for a new test plan instead of reusing the last one. */
  replan: z.boolean().default(false),
  preview: previewSpecSchema.optional(),
});
export type StartQaInput = z.infer<typeof startQaInputSchema>;

export const qaExecutionSchema = z.strictObject({
  agentRunId: z.uuid(),
  taskId: z.uuid(),
  qaLoopId: z.uuid().nullable(),
  status: z.string(),
});
export type QaExecution = z.infer<typeof qaExecutionSchema>;

export const defectIdParamsSchema = z.strictObject({ defectId: z.uuid() });

/** Stored QA evidence (screenshot or Playwright trace). Content is served separately. */
export const artifactSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid().nullable(),
  type: z.string(),
  name: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  agentRunId: z.uuid().nullable(),
  testCaseKey: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type Artifact = z.infer<typeof artifactSchema>;

export const artifactIdParamsSchema = z.strictObject({ artifactId: z.uuid() });
export const qaLoopIdParamsSchema = z.strictObject({ qaLoopId: z.uuid() });
export const listDefectsQuerySchema = z.strictObject({ status: defectStatusSchema.optional() });
