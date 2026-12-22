import {
  ACTOR_TYPES,
  AGENT_RUN_OUTCOMES,
  AGENT_STATUSES,
  APPROVAL_STATUSES,
  DOCUMENT_TYPES,
  LIVE_WORKSPACE_STATUSES,
  TERMINAL_AGENT_STATUSES,
  ACTIVE_WORKFLOW_STATUSES,
  WORKFLOW_EVENT_TYPES,
  WORKFLOW_OUTCOMES,
  TASK_EVENT_TYPES,
  PROJECT_STATUSES,
  TASK_STATUSES,
  WORKFLOW_PHASES,
  WORKFLOW_RUN_STATUSES,
  TOOL_CALL_STATUSES,
  WORKSPACE_STATUSES,
  DEFECT_SEVERITIES,
  DEFECT_STATUSES,
  QA_LOOP_STATUSES,
  TASK_KINDS,
  DELIVERY_STATUSES,
  WORKER_STATUSES,
  type ExecutionJobKind,
  type ScaffoldRecord,
  type WorkspaceResourceLimits,
} from "@atlas/contracts";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { createdAt, id, inList, timestamptz, updatedAt } from "./helpers.js";

type JsonObject = Record<string, unknown>;

export interface AgentRunErrorJson {
  failureClass: string;
  code: string;
  message: string;
  retryable: boolean;
}

/*
 * Core Atlas tables (ARCHITECTURE.md §8, IMPLEMENTATION_PLAN.md Phase 1).
 *
 * Conventions (ADR-004):
 * - UUID primary keys, `timestamptz` timestamps, snake_case columns.
 * - Status columns are text validated by Zod contracts and enforced by CHECK constraints.
 * - Foreign keys to `projects` use ON DELETE RESTRICT: projects are archived, never cascade-deleted,
 *   so audit and event history is preserved.
 * - Actors are recorded as (type, id) pairs until the authentication ADR introduces `users`.
 */

export const projects = pgTable(
  "projects",
  {
    id: id(),
    name: text("name").notNull(),
    description: text("description"),
    status: text("status", { enum: PROJECT_STATUSES }).notNull().default("draft"),
    settings: jsonb("settings").$type<JsonObject>().notNull().default({}),
    /** Model-spend budget for this project in USD; null uses the configured default (ADR-014). */
    budgetUsd: numeric("budget_usd", { precision: 12, scale: 4, mode: "number" }),
    /** Website template from the approved plan (ADR-015); null when none was selected. */
    templateId: text("template_id"),
    templateVersion: text("template_version"),
    templateRationale: text("template_rationale"),
    templateSelectedAt: timestamptz("template_selected_at"),
    archivedAt: timestamptz("archived_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("projects_created_at_idx").on(t.createdAt),
    check("projects_status_check", inList(t.status, PROJECT_STATUSES)),
    check("projects_budget_check", sql`${t.budgetUsd} is null or ${t.budgetUsd} > 0`),
  ],
);

export const agents = pgTable("agents", {
  id: id(),
  key: text("key").notNull().unique("agents_key_unique"),
  name: text("name").notNull(),
  role: text("role").notNull(),
  instructionsVersion: text("instructions_version").notNull(),
  modelConfig: jsonb("model_config").$type<JsonObject>().notNull().default({}),
  toolPolicy: jsonb("tool_policy").$type<JsonObject>().notNull().default({}),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    parentTaskId: uuid("parent_task_id").references((): AnyPgColumn => tasks.id, {
      onDelete: "restrict",
    }),
    /** `work` (from the plan) or `defect` (a QA-requested fix of `parent_task_id`). ADR-010. */
    kind: text("kind", { enum: TASK_KINDS }).notNull().default("work"),
    assignedAgentId: uuid("assigned_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: text("status", { enum: TASK_STATUSES }).notNull().default("pending"),
    priority: integer("priority").notNull().default(0),
    acceptanceCriteria: jsonb("acceptance_criteria").$type<string[]>().notNull().default([]),
    /** Workflow and approved plan document that created the task (ADR-008). */
    workflowRunId: uuid("workflow_run_id").references((): AnyPgColumn => workflowRuns.id, {
      onDelete: "restrict",
    }),
    sourceDocumentId: uuid("source_document_id").references((): AnyPgColumn => documents.id, {
      onDelete: "restrict",
    }),
    /** Task id within the plan (e.g. "T3"); with `source_document_id` it makes creation idempotent. */
    planKey: text("plan_key"),
    milestoneKey: text("milestone_key"),
    /** Evidence supplied when the task was completed (acceptance results, deliverables). */
    completionEvidence: jsonb("completion_evidence").$type<JsonObject>(),
    startedAt: timestamptz("started_at"),
    completedAt: timestamptz("completed_at"),
    dueAt: timestamptz("due_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tasks_project_status_idx").on(t.projectId, t.status),
    uniqueIndex("tasks_source_plan_key_idx").on(t.sourceDocumentId, t.planKey),
    check("tasks_status_check", inList(t.status, TASK_STATUSES)),
    check("tasks_kind_check", inList(t.kind, TASK_KINDS)),
    check(
      "tasks_defect_has_parent_check",
      sql`${t.kind} <> 'defect' or ${t.parentTaskId} is not null`,
    ),
    index("tasks_parent_idx").on(t.parentTaskId),
    check(
      "tasks_not_own_parent_check",
      sql`${t.parentTaskId} is null or ${t.parentTaskId} <> ${t.id}`,
    ),
  ],
);

export const workflowRuns = pgTable(
  "workflow_runs",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    graphName: text("graph_name").notNull(),
    threadId: text("thread_id").notNull().unique("workflow_runs_thread_id_unique"),
    graphVersion: text("graph_version"),
    status: text("status", { enum: WORKFLOW_RUN_STATUSES }).notNull().default("running"),
    currentPhase: text("current_phase", { enum: WORKFLOW_PHASES }).notNull().default("intake"),
    /** Final result once completed (`approved` / `rejected`). */
    outcome: text("outcome", { enum: WORKFLOW_OUTCOMES }),
    /**
     * Query mirror of what the workflow is waiting for (the LangGraph interrupt value). The
     * checkpointer remains the source of truth for execution state (ADR-007).
     */
    pendingAction: jsonb("pending_action").$type<JsonObject>(),
    /** Compact ids/counters for display; never document contents. */
    summary: jsonb("summary").$type<JsonObject>().notNull().default({}),
    pauseRequested: boolean("pause_requested").notNull().default(false),
    error: jsonb("error").$type<JsonObject>(),
    correlationId: text("correlation_id"),
    /** W3C traceparent of the request that started the workflow; resumed work links to it. */
    traceparent: text("traceparent"),
    startedAt: timestamptz("started_at").notNull().defaultNow(),
    endedAt: timestamptz("ended_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("workflow_runs_project_status_idx").on(t.projectId, t.status),
    check("workflow_runs_status_check", inList(t.status, WORKFLOW_RUN_STATUSES)),
    check("workflow_runs_phase_check", inList(t.currentPhase, WORKFLOW_PHASES)),
    check(
      "workflow_runs_outcome_check",
      sql`${t.outcome} is null or ${inList(t.outcome, WORKFLOW_OUTCOMES)}`,
    ),
    // One active planning workflow per project.
    uniqueIndex("workflow_runs_one_active_per_project_idx")
      .on(t.projectId, t.graphName)
      .where(
        sql`${t.status} in (${sql.raw(ACTIVE_WORKFLOW_STATUSES.map((s) => `'${s}'`).join(", "))})`,
      ),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: id(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "restrict" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    workflowRunId: uuid("workflow_run_id").references(() => workflowRuns.id, {
      onDelete: "restrict",
    }),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    status: text("status", { enum: AGENT_STATUSES }).notNull().default("queued"),
    /** Result kind once completed (e.g. `plan`, `clarification_needed`). */
    outcome: text("outcome", { enum: AGENT_RUN_OUTCOMES }),
    promptVersion: text("prompt_version"),
    correlationId: text("correlation_id"),
    /** Compact, validated input references (document ids), never document contents. */
    input: jsonb("input").$type<JsonObject>().notNull().default({}),
    /** Idempotency key of the workflow step that started this run (e.g. `analyze:2`). */
    workflowStep: text("workflow_step"),
    /** Attempt number for the step; a crash-interrupted step is retried as attempt + 1. */
    attempt: integer("attempt").notNull().default(1),
    /** Trace of the work that ran this agent (ADR-014). */
    traceId: text("trace_id"),
    /** Process instance executing the run; a run whose instance stopped beating is orphaned. */
    instanceId: text("instance_id"),
    /** Last status change or tool call; long silence marks a run as stalled. */
    lastActivityAt: timestamptz("last_activity_at"),
    /** Set when a user cancels a run executing in another process (a worker, ADR-017). */
    cancelRequestedAt: timestamptz("cancel_requested_at"),
    startedAt: timestamptz("started_at"),
    endedAt: timestamptz("ended_at"),
    error: jsonb("error").$type<AgentRunErrorJson>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("agent_runs_project_status_started_idx").on(t.projectId, t.status, t.startedAt),
    index("agent_runs_project_created_idx").on(t.projectId, t.createdAt),
    check("agent_runs_status_check", inList(t.status, AGENT_STATUSES)),
    check(
      "agent_runs_outcome_check",
      sql`${t.outcome} is null or ${inList(t.outcome, AGENT_RUN_OUTCOMES)}`,
    ),
    // At most one active run per agent per project (ADR-006). Enforced by the database so
    // concurrent submissions cannot both start.
    uniqueIndex("agent_runs_workflow_step_attempt_idx").on(
      t.workflowRunId,
      t.workflowStep,
      t.attempt,
    ),
    uniqueIndex("agent_runs_one_active_per_agent_idx")
      .on(t.projectId, t.agentId)
      .where(
        sql`${t.status} not in (${sql.raw(TERMINAL_AGENT_STATUSES.map((s) => `'${s}'`).join(", "))})`,
      ),
  ],
);

export const approvals = pgTable(
  "approvals",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "restrict" }),
    workflowRunId: uuid("workflow_run_id").references(() => workflowRuns.id, {
      onDelete: "restrict",
    }),
    requestedByType: text("requested_by_type", { enum: ACTOR_TYPES }).notNull(),
    requestedById: text("requested_by_id").notNull(),
    actionType: text("action_type").notNull(),
    targetRef: text("target_ref").notNull(),
    context: jsonb("context").$type<JsonObject>().notNull().default({}),
    status: text("status", { enum: APPROVAL_STATUSES }).notNull().default("pending"),
    decisionNote: text("decision_note"),
    reviewedByType: text("reviewed_by_type", { enum: ACTOR_TYPES }),
    reviewedById: text("reviewed_by_id"),
    reviewedAt: timestamptz("reviewed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("approvals_project_status_created_idx").on(t.projectId, t.status, t.createdAt),
    // At most one open approval per workflow.
    uniqueIndex("approvals_one_pending_per_workflow_idx")
      .on(t.workflowRunId)
      .where(sql`${t.status} = 'pending'`),
    check("approvals_status_check", inList(t.status, APPROVAL_STATUSES)),
    check("approvals_requested_by_type_check", inList(t.requestedByType, ACTOR_TYPES)),
    check(
      "approvals_reviewed_by_type_check",
      sql`${t.reviewedByType} is null or ${inList(t.reviewedByType, ACTOR_TYPES)}`,
    ),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    type: text("type", { enum: DOCUMENT_TYPES }).notNull(),
    title: text("title").notNull(),
    storageUri: text("storage_uri").notNull(),
    version: integer("version").notNull().default(1),
    contentType: text("content_type").notNull().default("application/json"),
    sizeBytes: integer("size_bytes").notNull().default(0),
    sha256: text("sha256"),
    /** The agent run that produced this document, if any. */
    agentRunId: uuid("agent_run_id").references(() => agentRuns.id, { onDelete: "restrict" }),
    createdByType: text("created_by_type", { enum: ACTOR_TYPES }).notNull(),
    createdById: text("created_by_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("documents_project_type_idx").on(t.projectId, t.type),
    index("documents_agent_run_idx").on(t.agentRunId),
    unique("documents_project_type_version_unique").on(t.projectId, t.type, t.version),
    check("documents_version_positive_check", sql`${t.version} >= 1`),
    check("documents_size_nonnegative_check", sql`${t.sizeBytes} >= 0`),
    check("documents_type_check", inList(t.type, DOCUMENT_TYPES)),
    check("documents_created_by_type_check", inList(t.createdByType, ACTOR_TYPES)),
  ],
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "restrict" }),
    type: text("type").notNull(),
    storageUri: text("storage_uri").notNull(),
    metadata: jsonb("metadata").$type<JsonObject>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("artifacts_project_created_idx").on(t.projectId, t.createdAt)],
);

export const agentEvents = pgTable(
  "agent_events",
  {
    /** The event's `eventId`; producers supply it so consumers can deduplicate. */
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    agentRunId: uuid("agent_run_id").references(() => agentRuns.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "restrict" }),
    eventType: text("event_type").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    correlationId: text("correlation_id").notNull(),
    causationId: text("causation_id"),
    payload: jsonb("payload").$type<JsonObject>().notNull().default({}),
    occurredAt: timestamptz("occurred_at").notNull(),
    recordedAt: timestamptz("recorded_at").notNull().defaultNow(),
    /** Monotonic order for the realtime publisher (ADR-012). */
    sequence: integer("sequence").generatedAlwaysAsIdentity(),
  },
  (t) => [
    index("agent_events_project_occurred_idx").on(t.projectId, t.occurredAt),
    index("agent_events_sequence_idx").on(t.sequence),
    index("agent_events_agent_run_idx").on(t.agentRunId),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    /** Null for system-level actions not tied to a project. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "restrict" }),
    actorType: text("actor_type", { enum: ACTOR_TYPES }).notNull(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    metadata: jsonb("metadata").$type<JsonObject>().notNull().default({}),
    correlationId: text("correlation_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_logs_project_created_idx").on(t.projectId, t.createdAt),
    index("audit_logs_target_idx").on(t.targetType, t.targetId),
    check("audit_logs_actor_type_check", inList(t.actorType, ACTOR_TYPES)),
  ],
);

/** One row per model call (ARCHITECTURE.md §8.1 `model_usage`). */
export const modelUsage = pgTable(
  "model_usage",
  {
    id: id(),
    agentRunId: uuid("agent_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "restrict" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    provider: text("provider").notNull(),
    /** Model that served the call (may differ from the requested model after a fallback). */
    model: text("model").notNull(),
    requestedModel: text("requested_model").notNull(),
    purpose: text("purpose").notNull(),
    succeeded: boolean("succeeded").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    /** Null when the model has no known price. */
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 12, scale: 6, mode: "number" }),
    pricingVersion: text("pricing_version").notNull(),
    providerRequestId: text("provider_request_id"),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
  },
  (t) => [
    index("model_usage_agent_run_idx").on(t.agentRunId),
    index("model_usage_project_created_idx").on(t.projectId, t.createdAt),
  ],
);

/** Workflow timeline (ARCHITECTURE.md §9). Producers supply `id` so duplicates collide. */
export const workflowEvents = pgTable(
  "workflow_events",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    workflowRunId: uuid("workflow_run_id")
      .notNull()
      .references(() => workflowRuns.id, { onDelete: "restrict" }),
    eventType: text("event_type", { enum: WORKFLOW_EVENT_TYPES }).notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    payload: jsonb("payload").$type<JsonObject>().notNull().default({}),
    actorType: text("actor_type", { enum: ACTOR_TYPES }).notNull(),
    actorId: text("actor_id").notNull(),
    correlationId: text("correlation_id"),
    occurredAt: timestamptz("occurred_at").notNull().defaultNow(),
    /** Monotonic order within the database, for stable timelines. */
    sequence: integer("sequence").generatedAlwaysAsIdentity(),
  },
  (t) => [
    index("workflow_events_workflow_sequence_idx").on(t.workflowRunId, t.sequence),
    index("workflow_events_sequence_idx").on(t.sequence),
    index("workflow_events_project_occurred_idx").on(t.projectId, t.occurredAt),
    check("workflow_events_type_check", inList(t.eventType, WORKFLOW_EVENT_TYPES)),
    check("workflow_events_actor_type_check", inList(t.actorType, ACTOR_TYPES)),
  ],
);

/** Directed task dependencies: `task_id` cannot start until `depends_on_task_id` completes. */
export const taskDependencies = pgTable(
  "task_dependencies",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    dependsOnTaskId: uuid("depends_on_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "task_dependencies_pk", columns: [t.taskId, t.dependsOnTaskId] }),
    index("task_dependencies_depends_on_idx").on(t.dependsOnTaskId),
    check("task_dependencies_not_self_check", sql`${t.taskId} <> ${t.dependsOnTaskId}`),
  ],
);

/** Task timeline: creation, assignment, status changes, dependency edits. */
export const taskEvents = pgTable(
  "task_events",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    eventType: text("event_type", { enum: TASK_EVENT_TYPES }).notNull(),
    payload: jsonb("payload").$type<JsonObject>().notNull().default({}),
    actorType: text("actor_type", { enum: ACTOR_TYPES }).notNull(),
    actorId: text("actor_id").notNull(),
    correlationId: text("correlation_id"),
    occurredAt: timestamptz("occurred_at").notNull().defaultNow(),
    sequence: integer("sequence").generatedAlwaysAsIdentity(),
  },
  (t) => [
    index("task_events_task_sequence_idx").on(t.taskId, t.sequence),
    index("task_events_sequence_idx").on(t.sequence),
    index("task_events_project_occurred_idx").on(t.projectId, t.occurredAt),
    check("task_events_type_check", inList(t.eventType, TASK_EVENT_TYPES)),
    check("task_events_actor_type_check", inList(t.actorType, ACTOR_TYPES)),
  ],
);

/**
 * Isolated execution workspaces (ARCHITECTURE.md §8.1 `workspaces`, §11; ADR-009). One live
 * workspace per project: concurrent tasks use separate git worktrees inside it.
 */
export const workspaces = pgTable(
  "workspaces",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    provider: text("provider").notNull(),
    /** Provider handle, e.g. the container name. Null until provisioned. */
    externalId: text("external_id"),
    /** Directory name under WORKSPACE_ROOT (never an absolute host path). */
    rootPath: text("root_path").notNull(),
    status: text("status", { enum: WORKSPACE_STATUSES }).notNull().default("provisioning"),
    image: text("image").notNull(),
    networkPolicy: text("network_policy").notNull().default("none"),
    resourceLimits: jsonb("resource_limits").$type<WorkspaceResourceLimits>().notNull(),
    lastError: jsonb("last_error").$type<AgentRunErrorJson>(),
    /** Template scaffold committed on the repository's main branch (ADR-015). */
    scaffold: jsonb("scaffold").$type<ScaffoldRecord>(),
    destroyedAt: timestamptz("destroyed_at"),
    /** Files deleted by an owner-confirmed purge (Phase 11); the row and audit history remain. */
    filesPurgedAt: timestamptz("files_purged_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("workspaces_project_status_idx").on(t.projectId, t.status),
    uniqueIndex("workspaces_one_live_per_project_idx")
      .on(t.projectId)
      .where(
        sql`${t.status} in (${sql.raw(LIVE_WORKSPACE_STATUSES.map((s) => `'${s}'`).join(", "))})`,
      ),
    check("workspaces_status_check", inList(t.status, WORKSPACE_STATUSES)),
    check("workspaces_network_policy_check", sql`${t.networkPolicy} = 'none'`),
  ],
);

/** Every tool call an agent makes, allowed or denied (ARCHITECTURE.md §8.1 `tool_calls`). */
export const toolCalls = pgTable(
  "tool_calls",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    agentRunId: uuid("agent_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "restrict" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "restrict" }),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "restrict" }),
    toolName: text("tool_name").notNull(),
    status: text("status", { enum: TOOL_CALL_STATUSES }).notNull(),
    /** Redacted, bounded summaries: never full file contents or command output. */
    inputSummary: jsonb("input_summary").$type<JsonObject>().notNull().default({}),
    outputSummary: jsonb("output_summary").$type<JsonObject>().notNull().default({}),
    error: jsonb("error").$type<{ code: string; message: string }>(),
    durationMs: integer("duration_ms").notNull().default(0),
    correlationId: text("correlation_id"),
    traceId: text("trace_id"),
    spanId: text("span_id"),
    startedAt: timestamptz("started_at").notNull(),
    sequence: integer("sequence").generatedAlwaysAsIdentity(),
  },
  (t) => [
    index("tool_calls_agent_run_sequence_idx").on(t.agentRunId, t.sequence),
    index("tool_calls_project_started_idx").on(t.projectId, t.startedAt),
    check("tool_calls_status_check", inList(t.status, TOOL_CALL_STATUSES)),
  ],
);

/** Defects found by QA (ADR-010). Each has a defect task the developer fixes. */
export const defects = pgTable(
  "defects",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    /** The task whose acceptance criteria failed. */
    sourceTaskId: uuid("source_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    /** The `defect` task assigned to the developer. */
    defectTaskId: uuid("defect_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    foundByRunId: uuid("found_by_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "restrict" }),
    lastCheckedRunId: uuid("last_checked_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "restrict" }),
    testCaseKey: text("test_case_key").notNull(),
    criterion: text("criterion").notNull(),
    severity: text("severity", { enum: DEFECT_SEVERITIES }).notNull(),
    title: text("title").notNull(),
    reproductionSteps: jsonb("reproduction_steps").$type<string[]>().notNull(),
    expected: text("expected").notNull(),
    actual: text("actual").notNull(),
    evidence: jsonb("evidence").$type<JsonObject>().notNull(),
    status: text("status", { enum: DEFECT_STATUSES }).notNull().default("open"),
    fixAttempts: integer("fix_attempts").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("defects_source_task_idx").on(t.sourceTaskId, t.status),
    uniqueIndex("defects_defect_task_idx").on(t.defectTaskId),
    // One unresolved defect per failing test case of a task: re-runs update it, not duplicate it.
    uniqueIndex("defects_one_open_per_case_idx")
      .on(t.sourceTaskId, t.testCaseKey)
      .where(sql`${t.status} in ('open', 'escalated')`),
    check("defects_status_check", inList(t.status, DEFECT_STATUSES)),
    check("defects_severity_check", inList(t.severity, DEFECT_SEVERITIES)),
  ],
);

/** Bounded QA → fix → re-verify loops (ADR-010). State is persisted so restarts are explicit. */
export const qaLoops = pgTable(
  "qa_loops",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    status: text("status", { enum: QA_LOOP_STATUSES }).notNull().default("active"),
    qaRuns: integer("qa_runs").notNull().default(0),
    maxQaRuns: integer("max_qa_runs").notNull(),
    maxFixAttempts: integer("max_fix_attempts").notNull(),
    escalationReason: text("escalation_reason"),
    correlationId: text("correlation_id"),
    endedAt: timestamptz("ended_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("qa_loops_project_idx").on(t.projectId, t.status),
    uniqueIndex("qa_loops_one_active_per_task_idx")
      .on(t.taskId)
      .where(sql`${t.status} = 'active'`),
    check("qa_loops_status_check", inList(t.status, QA_LOOP_STATUSES)),
    check("qa_loops_limits_check", sql`${t.maxQaRuns} > 0 and ${t.maxFixAttempts} > 0`),
  ],
);

// ---------------------------------------------------------------- observability (ADR-014)

export const SPAN_KINDS = ["internal", "server", "client", "producer", "consumer"] as const;
export const SPAN_STATUSES = ["unset", "ok", "error"] as const;

/**
 * Finished OpenTelemetry spans kept locally so a task can be traced without a tracing backend.
 * Atlas ids are copied out of the attributes into indexed columns; they are not foreign keys,
 * because spans describe work, not ownership. Pruned after a retention period.
 */
export const traceSpans = pgTable(
  "trace_spans",
  {
    traceId: text("trace_id").notNull(),
    spanId: text("span_id").notNull(),
    parentSpanId: text("parent_span_id"),
    name: text("name").notNull(),
    kind: text("kind", { enum: SPAN_KINDS }).notNull(),
    status: text("status", { enum: SPAN_STATUSES }).notNull(),
    statusMessage: text("status_message"),
    service: text("service").notNull(),
    startedAt: timestamptz("started_at").notNull(),
    durationMs: numeric("duration_ms", { precision: 14, scale: 3, mode: "number" }).notNull(),
    projectId: uuid("project_id"),
    taskId: uuid("task_id"),
    agentRunId: uuid("agent_run_id"),
    workflowRunId: uuid("workflow_run_id"),
    attributes: jsonb("attributes").$type<Record<string, string | number | boolean>>().notNull(),
    events: jsonb("events").$type<JsonObject[]>().notNull().default([]),
  },
  (t) => [
    primaryKey({ columns: [t.traceId, t.spanId] }),
    index("trace_spans_started_idx").on(t.startedAt),
    index("trace_spans_task_idx").on(t.taskId),
    index("trace_spans_agent_run_idx").on(t.agentRunId),
    index("trace_spans_project_started_idx").on(t.projectId, t.startedAt),
    check("trace_spans_kind_check", inList(t.kind, SPAN_KINDS)),
    check("trace_spans_status_check", inList(t.status, SPAN_STATUSES)),
  ],
);

export const COMPONENT_STATUSES = ["ok", "degraded", "failed", "stopped"] as const;

/** Latest heartbeat per component and process instance. */
export const componentHeartbeats = pgTable(
  "component_heartbeats",
  {
    component: text("component").notNull(),
    instanceId: text("instance_id").notNull(),
    host: text("host").notNull(),
    pid: integer("pid").notNull(),
    status: text("status", { enum: COMPONENT_STATUSES }).notNull(),
    details: jsonb("details").$type<JsonObject>().notNull().default({}),
    startedAt: timestamptz("started_at").notNull(),
    beatAt: timestamptz("beat_at").notNull(),
    intervalMs: integer("interval_ms").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.component, t.instanceId] }),
    index("component_heartbeats_beat_idx").on(t.beatAt),
    check("component_heartbeats_status_check", inList(t.status, COMPONENT_STATUSES)),
  ],
);

export const EVALUATION_MODES = ["replay", "live"] as const;

/** One execution of an agent evaluation suite (AGENTS.md §10). */
export const evaluationRuns = pgTable(
  "evaluation_runs",
  {
    id: id(),
    suite: text("suite").notNull(),
    datasetVersion: text("dataset_version").notNull(),
    agentKey: text("agent_key").notNull(),
    agentVersion: text("agent_version").notNull(),
    promptVersion: text("prompt_version").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    mode: text("mode", { enum: EVALUATION_MODES }).notNull(),
    caseCount: integer("case_count").notNull(),
    passedCount: integer("passed_count").notNull(),
    /** Hash of every case's verdicts and output hashes: equal fingerprints mean equal results. */
    fingerprint: text("fingerprint").notNull(),
    startedAt: timestamptz("started_at").notNull(),
    endedAt: timestamptz("ended_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("evaluation_runs_suite_created_idx").on(t.suite, t.createdAt),
    check("evaluation_runs_mode_check", inList(t.mode, EVALUATION_MODES)),
    check("evaluation_runs_counts_check", sql`${t.passedCount} between 0 and ${t.caseCount}`),
  ],
);

export const evaluationResults = pgTable(
  "evaluation_results",
  {
    id: id(),
    evaluationRunId: uuid("evaluation_run_id")
      .notNull()
      .references(() => evaluationRuns.id, { onDelete: "cascade" }),
    caseId: text("case_id").notNull(),
    passed: boolean("passed").notNull(),
    checks: jsonb("checks").$type<JsonObject[]>().notNull(),
    outputHash: text("output_hash"),
    durationMs: integer("duration_ms").notNull(),
  },
  (t) => [unique("evaluation_results_run_case_unique").on(t.evaluationRunId, t.caseId)],
);

/**
 * Delivery packages (ADR-015): a branch's source archive, baseline check results, documents, QA
 * evidence, and known limitations, packaged as one artifact with a stored report.
 */
export const deliveries = pgTable(
  "deliveries",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "restrict" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    branch: text("branch").notNull(),
    head: text("head"),
    templateId: text("template_id"),
    status: text("status", { enum: DELIVERY_STATUSES }).notNull().default("building"),
    checksPassed: boolean("checks_passed"),
    packageArtifactId: uuid("package_artifact_id").references(() => artifacts.id, {
      onDelete: "restrict",
    }),
    reportDocumentId: uuid("report_document_id").references(() => documents.id, {
      onDelete: "restrict",
    }),
    previewUrl: text("preview_url"),
    error: jsonb("error").$type<{ code: string; message: string }>(),
    createdByType: text("created_by_type", { enum: ACTOR_TYPES }).notNull(),
    createdById: text("created_by_id").notNull(),
    instanceId: text("instance_id"),
    createdAt: createdAt(),
    completedAt: timestamptz("completed_at"),
  },
  (t) => [
    index("deliveries_project_created_idx").on(t.projectId, t.createdAt),
    // One delivery builds at a time per project (they share the workspace).
    uniqueIndex("deliveries_one_building_per_project_idx")
      .on(t.projectId)
      .where(sql`${t.status} = 'building'`),
    check("deliveries_status_check", inList(t.status, DELIVERY_STATUSES)),
    check("deliveries_created_by_type_check", inList(t.createdByType, ACTOR_TYPES)),
  ],
);

/**
 * Registered execution workers (ADR-017): local or remote processes that consume execution jobs.
 * A worker registers on start and beats while running; the owner can disable it.
 */
export const workers = pgTable(
  "workers",
  {
    /** The worker process's instance id (also used in `agent_runs.instance_id`). */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    host: text("host").notNull(),
    version: text("version").notNull(),
    capabilities: jsonb("capabilities").$type<ExecutionJobKind[]>().notNull(),
    status: text("status", { enum: WORKER_STATUSES }).notNull().default("active"),
    heartbeatIntervalMs: integer("heartbeat_interval_ms").notNull(),
    activeJobs: integer("active_jobs").notNull().default(0),
    registeredAt: timestamptz("registered_at").notNull().defaultNow(),
    lastSeenAt: timestamptz("last_seen_at").notNull().defaultNow(),
  },
  (t) => [
    index("workers_last_seen_idx").on(t.lastSeenAt),
    check("workers_status_check", inList(t.status, WORKER_STATUSES)),
  ],
);
