import { z } from "zod";

/**
 * Observability, budgets, and evaluations (Phase 9, ADR-014): the read models behind the
 * office's monitoring view and the budget endpoints.
 */

const iso = z.iso.datetime({ offset: true });
const scalar = z.union([z.string(), z.number(), z.boolean()]);

// --------------------------------------------------------------------------------- budgets

export const projectBudgetSchema = z.strictObject({
  projectId: z.uuid(),
  limitUsd: z.number().positive(),
  /** `project` when the project has its own limit, else the configured default. */
  source: z.enum(["project", "default"]),
  spentUsd: z.number().nonnegative(),
  remainingUsd: z.number().nonnegative(),
  usedFraction: z.number().nonnegative(),
  /** At or above 80% of the limit. */
  warning: z.boolean(),
  /** New agent work is refused (`budget_exceeded`). */
  exhausted: z.boolean(),
  /** Model calls without a known price (counted as $0 in `spentUsd`). */
  unpricedCalls: z.number().int().nonnegative(),
  pricingVersions: z.array(z.string()),
});
export type ProjectBudget = z.infer<typeof projectBudgetSchema>;

/** `PUT /projects/:projectId/budget`: owner only; `null` returns to the default. */
export const setProjectBudgetInputSchema = z.strictObject({
  limitUsd: z.number().positive().max(10_000).nullable(),
});
export type SetProjectBudgetInput = z.infer<typeof setProjectBudgetInputSchema>;

// -------------------------------------------------------------------------------- traces

export const traceSpanSchema = z.strictObject({
  traceId: z.string(),
  spanId: z.string(),
  parentSpanId: z.string().nullable(),
  name: z.string(),
  kind: z.enum(["internal", "server", "client", "producer", "consumer"]),
  status: z.enum(["unset", "ok", "error"]),
  statusMessage: z.string().nullable(),
  service: z.string(),
  startedAt: iso,
  durationMs: z.number().nonnegative(),
  attributes: z.record(z.string(), scalar),
  events: z.array(
    z.strictObject({ name: z.string(), at: z.string(), attributes: z.record(z.string(), scalar) }),
  ),
});
export type TraceSpan = z.infer<typeof traceSpanSchema>;

export const traceSchema = z.strictObject({
  traceId: z.string(),
  spans: z.array(traceSpanSchema),
});
export type Trace = z.infer<typeof traceSchema>;

export const traceSummarySchema = z.strictObject({
  traceId: z.string(),
  rootName: z.string(),
  startedAt: iso,
  durationMs: z.number().nonnegative(),
  spanCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  projectId: z.uuid().nullable(),
  taskId: z.uuid().nullable(),
});
export type TraceSummary = z.infer<typeof traceSummarySchema>;

/** `GET /tasks/:taskId/trace`: every trace that touched the task, oldest first. */
export const taskTraceSchema = z.strictObject({
  taskId: z.uuid(),
  traces: z.array(traceSchema),
});
export type TaskTrace = z.infer<typeof taskTraceSchema>;

// ----------------------------------------------------------------------------- monitoring

export const componentHealthSchema = z.strictObject({
  component: z.string(),
  instanceId: z.string(),
  host: z.string(),
  pid: z.number().int(),
  status: z.enum(["ok", "degraded", "failed", "stopped"]),
  /** `stale`: missed three heartbeat intervals (the process may have died). */
  freshness: z.enum(["fresh", "stale"]),
  beatAt: iso,
  startedAt: iso,
  intervalMs: z.number().int().positive(),
  details: z.record(z.string(), z.union([scalar, z.null()])),
});
export type ComponentHealth = z.infer<typeof componentHealthSchema>;

export const runHealthSchema = z.strictObject({
  runId: z.uuid(),
  agentKey: z.string(),
  projectId: z.uuid(),
  taskId: z.uuid().nullable(),
  status: z.string(),
  reason: z.enum(["orphaned", "stalled"]),
  instanceId: z.string().nullable(),
  traceId: z.string().nullable(),
  lastActivityAt: iso.nullable(),
  idleMs: z.number().nonnegative(),
});
export type RunHealth = z.infer<typeof runHealthSchema>;

export const agentRunStatsSchema = z.strictObject({
  agentKey: z.string(),
  total: z.number().int().nonnegative(),
  byStatus: z.record(z.string(), z.number().int().nonnegative()),
  p50Ms: z.number().nullable(),
  p95Ms: z.number().nullable(),
});

export const toolCallStatsSchema = z.strictObject({
  toolName: z.string(),
  total: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  denied: z.number().int().nonnegative(),
  p95Ms: z.number().nullable(),
});

export const workQueueSchema = z.strictObject({
  queuedRuns: z.number().int().nonnegative(),
  oldestQueuedAt: iso.nullable(),
  activeRuns: z.number().int().nonnegative(),
  runningWorkflows: z.number().int().nonnegative(),
  waitingWorkflows: z.number().int().nonnegative(),
  oldestWaitingWorkflowAt: iso.nullable(),
});

export const spendBreakdownSchema = z.strictObject({
  agentKey: z.string(),
  provider: z.string(),
  model: z.string(),
  pricingVersion: z.string(),
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  unpricedCalls: z.number().int().nonnegative(),
});
export type SpendBreakdown = z.infer<typeof spendBreakdownSchema>;

export const projectSpendSchema = projectBudgetSchema.extend({ projectName: z.string() });
export type ProjectSpend = z.infer<typeof projectSpendSchema>;

/** `GET /monitoring/overview` */
export const monitoringOverviewSchema = z.strictObject({
  generatedAt: iso,
  windowHours: z.number().positive(),
  components: z.array(componentHealthSchema),
  queue: workQueueSchema,
  runHealth: z.array(runHealthSchema),
  agents: z.array(agentRunStatsSchema),
  tools: z.array(toolCallStatsSchema),
  spend: z.strictObject({
    projects: z.array(projectSpendSchema),
    breakdown: z.array(spendBreakdownSchema),
  }),
  recentTraces: z.array(traceSummarySchema),
  telemetry: z.strictObject({
    otlpExport: z.boolean(),
    langsmith: z.boolean(),
    spanRetentionDays: z.number().nonnegative(),
  }),
});
export type MonitoringOverview = z.infer<typeof monitoringOverviewSchema>;

export const monitoringQuerySchema = z.strictObject({
  windowHours: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .default(24),
});

// ---------------------------------------------------------------------------- evaluations

export const evaluationCheckSchema = z.strictObject({
  check: z.string(),
  passed: z.boolean(),
  detail: z.string(),
});
export type EvaluationCheck = z.infer<typeof evaluationCheckSchema>;

export const evaluationRunSchema = z.strictObject({
  id: z.uuid(),
  suite: z.string(),
  datasetVersion: z.string(),
  agentKey: z.string(),
  agentVersion: z.string(),
  promptVersion: z.string(),
  provider: z.string(),
  model: z.string(),
  mode: z.enum(["replay", "live"]),
  caseCount: z.number().int().nonnegative(),
  passedCount: z.number().int().nonnegative(),
  fingerprint: z.string(),
  startedAt: iso,
  endedAt: iso,
  createdAt: iso,
});
export type EvaluationRun = z.infer<typeof evaluationRunSchema>;

export const evaluationCaseResultSchema = z.strictObject({
  caseId: z.string(),
  passed: z.boolean(),
  checks: z.array(evaluationCheckSchema),
  outputHash: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
});
export type EvaluationCaseResult = z.infer<typeof evaluationCaseResultSchema>;

export const evaluationRunDetailSchema = evaluationRunSchema.extend({
  results: z.array(evaluationCaseResultSchema),
});
export type EvaluationRunDetail = z.infer<typeof evaluationRunDetailSchema>;
