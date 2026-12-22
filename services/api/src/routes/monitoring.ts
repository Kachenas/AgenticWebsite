import {
  monitoringQuerySchema,
  projectIdParamsSchema,
  setProjectBudgetInputSchema,
  taskIdParamsSchema,
  type ComponentHealth,
  type MonitoringOverview,
  type ProjectBudget,
  type RunHealth,
  type Trace,
  type TraceSpan,
} from "@atlas/contracts";
import {
  agentRunStats,
  getEvaluationRun,
  getTask,
  listEvaluationRuns,
  listHeartbeats,
  listRecentTraces,
  listTraceIdsForTask,
  listTraceSpans,
  projectSpendSummary,
  projectUsageInfo,
  listRunIdsForTask,
  recordAudit,
  setProjectBudgetUsd,
  spendBreakdown,
  toolCallStats,
  workQueueStats,
  type Actor,
  type AtlasDatabase,
  type EvaluationRunRow,
  type ProjectRepository,
  type TraceSpanRow,
} from "@atlas/database";
import { heartbeatFreshness } from "@atlas/observability";
import { BUDGET_WARNING_FRACTION, projectBudget } from "@atlas/orchestrator";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import { requireRole } from "../auth.js";
import { notFound, parseOrThrow } from "../errors.js";

export interface MonitoringRouteOptions {
  db: AtlasDatabase;
  projects: ProjectRepository;
  resolveActor: (request: FastifyRequest) => Actor;
  defaultBudgetUsd: number;
  /** Latest stuck-run findings from the run monitor. */
  runHealth: () => RunHealth[];
  telemetry: MonitoringOverview["telemetry"];
}

const traceParamsSchema = z.strictObject({ traceId: z.string().regex(/^[0-9a-f]{32}$/) });
const evaluationParamsSchema = z.strictObject({ evaluationRunId: z.uuid() });
const evaluationsQuerySchema = z.strictObject({
  suite: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function spanDto(row: TraceSpanRow): TraceSpan {
  return {
    traceId: row.traceId,
    spanId: row.spanId,
    parentSpanId: row.parentSpanId,
    name: row.name,
    kind: row.kind,
    status: row.status,
    statusMessage: row.statusMessage,
    service: row.service,
    startedAt: row.startedAt.toISOString(),
    durationMs: row.durationMs,
    attributes: row.attributes,
    events: row.events as TraceSpan["events"],
  };
}

function evaluationDto(row: EvaluationRunRow) {
  return {
    ...row,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Monitoring, budgets, traces, and evaluation results (Phase 9, ADR-014). Everything is read
 * from PostgreSQL, so the view works without a telemetry collector and survives restarts.
 */
export function registerMonitoringRoutes(
  app: FastifyInstance,
  options: MonitoringRouteOptions,
): void {
  const { db, projects } = options;

  async function budgetFor(projectId: string): Promise<ProjectBudget> {
    const status = await projectBudget(db, projectId, options.defaultBudgetUsd);
    const usage = await projectUsageInfo(db, projectId);
    return {
      projectId,
      limitUsd: status.limitUsd,
      source: status.source,
      spentUsd: round(status.spentUsd),
      remainingUsd: round(status.remainingUsd),
      usedFraction: round(status.usedFraction),
      warning: status.warning,
      exhausted: status.exhausted,
      unpricedCalls: usage.unpricedCalls,
      pricingVersions: usage.pricingVersions,
    };
  }

  app.get("/projects/:projectId/budget", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    if (!(await projects.getById(projectId))) throw notFound("Project not found");
    return budgetFor(projectId);
  });

  /** Changing a budget is a protected action (AGENTS.md §9): owner only, audited. */
  app.put("/projects/:projectId/budget", async (request) => {
    requireRole(request, "owner");
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const { limitUsd } = parseOrThrow(setProjectBudgetInputSchema, request.body, "body");
    const before = await budgetFor(projectId).catch(() => null);
    const updated = await db.transaction(async (tx) => {
      if (!(await setProjectBudgetUsd(tx, projectId, limitUsd))) return false;
      await recordAudit(tx, {
        projectId,
        actor: options.resolveActor(request),
        action: "project.budget_changed",
        targetType: "project",
        targetId: projectId,
        metadata: { from: before?.source === "project" ? before.limitUsd : null, to: limitUsd },
        correlationId: request.correlationId,
      });
      return true;
    });
    if (!updated) throw notFound("Project not found");
    request.log.info({ projectId, limitUsd }, "project budget changed");
    return budgetFor(projectId);
  });

  app.get("/monitoring/overview", async (request): Promise<MonitoringOverview> => {
    const { windowHours } = parseOrThrow(monitoringQuerySchema, request.query, "query");
    const now = new Date();
    const since = new Date(now.getTime() - windowHours * 3_600_000);
    const [heartbeats, queue, agents, tools, spendRows, breakdown, traces] = await Promise.all([
      listHeartbeats(db, since),
      workQueueStats(db),
      agentRunStats(db, since),
      toolCallStats(db, since),
      projectSpendSummary(db),
      spendBreakdown(db, { since }),
      listRecentTraces(db, { since, limit: 25 }),
    ]);
    const components: ComponentHealth[] = heartbeats.map((h) => ({
      component: h.component,
      instanceId: h.instanceId,
      host: h.host,
      pid: h.pid,
      status: h.status,
      freshness: h.status === "stopped" ? "fresh" : heartbeatFreshness(h.beatAt, h.intervalMs, now),
      beatAt: h.beatAt.toISOString(),
      startedAt: h.startedAt.toISOString(),
      intervalMs: h.intervalMs,
      details: h.details as ComponentHealth["details"],
    }));
    return {
      generatedAt: now.toISOString(),
      windowHours,
      components,
      queue: {
        ...queue,
        oldestQueuedAt: queue.oldestQueuedAt?.toISOString() ?? null,
        oldestWaitingWorkflowAt: queue.oldestWaitingWorkflowAt?.toISOString() ?? null,
      },
      runHealth: options.runHealth(),
      agents,
      tools,
      spend: {
        projects: spendRows.map((p) => {
          const limitUsd = p.budgetUsd ?? options.defaultBudgetUsd;
          const usedFraction = p.spentUsd / limitUsd;
          return {
            projectId: p.projectId,
            projectName: p.projectName,
            limitUsd,
            source: p.budgetUsd === null ? "default" : "project",
            spentUsd: round(p.spentUsd),
            remainingUsd: round(Math.max(0, limitUsd - p.spentUsd)),
            usedFraction: round(usedFraction),
            warning: usedFraction >= BUDGET_WARNING_FRACTION,
            exhausted: p.spentUsd >= limitUsd,
            unpricedCalls: p.unpricedCalls,
            pricingVersions: [],
          };
        }),
        breakdown: breakdown.map((b) => ({ ...b, costUsd: round(b.costUsd) })),
      },
      recentTraces: traces.map((t) => ({ ...t, startedAt: t.startedAt.toISOString() })),
      telemetry: options.telemetry,
    };
  });

  app.get("/traces/:traceId", async (request): Promise<Trace> => {
    const { traceId } = parseOrThrow(traceParamsSchema, request.params, "params");
    const spans = await listTraceSpans(db, traceId);
    if (spans.length === 0) throw notFound("Trace not found (spans are kept for a limited time)");
    return { traceId, spans: spans.map(spanDto) };
  });

  /** Every trace that touched a task: its requests, agent runs, and tool calls. */
  app.get("/tasks/:taskId/trace", async (request) => {
    const { taskId } = parseOrThrow(taskIdParamsSchema, request.params, "params");
    if (!(await getTask(db, taskId))) throw notFound("Task not found");
    const runIds = await listRunIdsForTask(db, taskId);
    const ids = await listTraceIdsForTask(db, taskId, runIds);
    const traces: Trace[] = [];
    for (const { traceId } of [...ids].reverse()) {
      traces.push({ traceId, spans: (await listTraceSpans(db, traceId)).map(spanDto) });
    }
    return { taskId, traces };
  });

  app.get("/evaluations", async (request) => {
    const { suite, limit } = parseOrThrow(evaluationsQuerySchema, request.query, "query");
    const rows = await listEvaluationRuns(db, suite ? { limit, suite } : { limit });
    return { items: rows.map(evaluationDto) };
  });

  app.get("/evaluations/:evaluationRunId", async (request) => {
    const { evaluationRunId } = parseOrThrow(evaluationParamsSchema, request.params, "params");
    const found = await getEvaluationRun(db, evaluationRunId);
    if (!found) throw notFound("Evaluation run not found");
    return {
      ...evaluationDto(found.run),
      results: found.results.map((r) => ({
        caseId: r.caseId,
        passed: r.passed,
        checks: r.checks,
        outputHash: r.outputHash,
        durationMs: r.durationMs,
      })),
    };
  });
}

const round = (v: number) => Math.round(v * 10_000) / 10_000;
