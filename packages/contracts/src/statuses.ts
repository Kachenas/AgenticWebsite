import { z } from "zod";

/**
 * Durable status vocabularies for persisted records.
 *
 * ARCHITECTURE.md defines the agent status list (§5) and the workflow phase list (§6.1).
 * The task, workflow-run, approval, and project lists are Phase 1 proposals: see
 * docs/adr/ADR-004-phase-1-persistence-conventions.md.
 */

export const PROJECT_STATUSES = ["draft", "active", "archived"] as const;
export const projectStatusSchema = z.enum(PROJECT_STATUSES);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

export const TASK_STATUSES = [
  "pending",
  "ready",
  "in_progress",
  "blocked",
  "in_review",
  "completed",
  "failed",
  "cancelled",
] as const;
export const taskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const WORKFLOW_RUN_STATUSES = [
  "running",
  "waiting",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const;
export const workflowRunStatusSchema = z.enum(WORKFLOW_RUN_STATUSES);
export type WorkflowRunStatus = z.infer<typeof workflowRunStatusSchema>;

/** ARCHITECTURE.md §6.1 `ProjectWorkflowState.currentPhase`. */
export const WORKFLOW_PHASES = [
  "intake",
  "clarification",
  "planning",
  "approval",
  "design",
  "development",
  "testing",
  "review",
  "delivery",
  "blocked",
  "completed",
] as const;
export const workflowPhaseSchema = z.enum(WORKFLOW_PHASES);
export type WorkflowPhase = z.infer<typeof workflowPhaseSchema>;

export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "revision_requested",
  "cancelled",
] as const;
export const approvalStatusSchema = z.enum(APPROVAL_STATUSES);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

/** Who performed an action (ARCHITECTURE.md §9 event envelope `actor.type`). */
export const ACTOR_TYPES = ["user", "agent", "system"] as const;
export const actorTypeSchema = z.enum(ACTOR_TYPES);
export type ActorType = z.infer<typeof actorTypeSchema>;
