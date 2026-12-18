import {
  ACTOR_TYPES,
  AGENT_STATUSES,
  APPROVAL_STATUSES,
  PROJECT_STATUSES,
  TASK_STATUSES,
  WORKFLOW_PHASES,
  WORKFLOW_RUN_STATUSES,
} from "@atlas/contracts";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { createdAt, id, inList, timestamptz, updatedAt } from "./helpers.js";

type JsonObject = Record<string, unknown>;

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
    archivedAt: timestamptz("archived_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("projects_created_at_idx").on(t.createdAt),
    check("projects_status_check", inList(t.status, PROJECT_STATUSES)),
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
    assignedAgentId: uuid("assigned_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: text("status", { enum: TASK_STATUSES }).notNull().default("pending"),
    priority: integer("priority").notNull().default(0),
    acceptanceCriteria: jsonb("acceptance_criteria").$type<string[]>().notNull().default([]),
    dueAt: timestamptz("due_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tasks_project_status_idx").on(t.projectId, t.status),
    check("tasks_status_check", inList(t.status, TASK_STATUSES)),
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
    status: text("status", { enum: WORKFLOW_RUN_STATUSES }).notNull().default("running"),
    currentPhase: text("current_phase", { enum: WORKFLOW_PHASES }).notNull().default("intake"),
    startedAt: timestamptz("started_at").notNull().defaultNow(),
    endedAt: timestamptz("ended_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("workflow_runs_project_status_idx").on(t.projectId, t.status),
    check("workflow_runs_status_check", inList(t.status, WORKFLOW_RUN_STATUSES)),
    check("workflow_runs_phase_check", inList(t.currentPhase, WORKFLOW_PHASES)),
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
    startedAt: timestamptz("started_at"),
    endedAt: timestamptz("ended_at"),
    error: jsonb("error").$type<{ code: string; message: string; retryable: boolean }>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("agent_runs_project_status_started_idx").on(t.projectId, t.status, t.startedAt),
    check("agent_runs_status_check", inList(t.status, AGENT_STATUSES)),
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
    type: text("type").notNull(),
    title: text("title").notNull(),
    storageUri: text("storage_uri").notNull(),
    version: integer("version").notNull().default(1),
    createdByType: text("created_by_type", { enum: ACTOR_TYPES }).notNull(),
    createdById: text("created_by_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("documents_project_type_idx").on(t.projectId, t.type),
    check("documents_version_positive_check", sql`${t.version} >= 1`),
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
  },
  (t) => [
    index("agent_events_project_occurred_idx").on(t.projectId, t.occurredAt),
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
