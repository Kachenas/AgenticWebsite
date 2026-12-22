import { z } from "zod";

import { agentRunOutcomeSchema, agentStatusSchema } from "./agent-status.js";
import { developerRunInputSchema } from "./developer.js";
import { qaRunInputSchema } from "./qa.js";
import { actorTypeSchema } from "./statuses.js";

export const BRIEF_MIN_LENGTH = 20;
export const BRIEF_MAX_LENGTH = 20_000;
export const CLARIFICATION_ANSWER_MAX_LENGTH = 4_000;
export const MAX_CLARIFICATION_ANSWERS = 20;

/** `POST /projects/:projectId/briefs` */
export const submitBriefInputSchema = z.strictObject({
  brief: z.string().trim().min(BRIEF_MIN_LENGTH).max(BRIEF_MAX_LENGTH),
});
export type SubmitBriefInput = z.infer<typeof submitBriefInputSchema>;

/** `POST /agent-runs/:runId/clarifications` */
export const submitClarificationsInputSchema = z.strictObject({
  answers: z
    .array(
      z.strictObject({
        questionId: z.string().trim().min(1).max(32),
        answer: z.string().trim().min(1).max(CLARIFICATION_ANSWER_MAX_LENGTH),
      }),
    )
    .min(1)
    .max(MAX_CLARIFICATION_ANSWERS),
});
export type SubmitClarificationsInput = z.infer<typeof submitClarificationsInputSchema>;

export const agentRunIdParamsSchema = z.strictObject({ runId: z.uuid() });
export const documentIdParamsSchema = z.strictObject({ documentId: z.uuid() });

/** Document types persisted by the planning flow. */
export const DOCUMENT_TYPES = [
  "brief",
  "clarification_request",
  "clarification_response",
  "requirements",
  "project_plan",
  /** Developer run result: summary, changed files, commit, and commands run (ADR-009). */
  "implementation_report",
  /** QA test plan written by the QA agent and reused for verification runs (ADR-010). */
  "qa_test_plan",
  /** QA run results: per-case outcomes, acceptance results, artifacts, defects (ADR-010). */
  "qa_report",
  /** Delivery package report: source, checks, QA evidence, limitations (ADR-015). */
  "delivery_report",
] as const;
export const documentTypeSchema = z.enum(DOCUMENT_TYPES);
export type DocumentType = z.infer<typeof documentTypeSchema>;

/** Failure classes from AGENTS.md §8. */
export const FAILURE_CLASSES = [
  "validation_error",
  "provider_error",
  "tool_error",
  "workspace_error",
  "permission_denied",
  "budget_exceeded",
  "timeout",
  "quality_failure",
  "cancelled",
  "interrupted",
] as const;
export const failureClassSchema = z.enum(FAILURE_CLASSES);
export type FailureClass = z.infer<typeof failureClassSchema>;

export const agentRunErrorSchema = z.strictObject({
  failureClass: failureClassSchema,
  /** Stable machine-readable code, e.g. "rate_limited", "invalid_output". */
  code: z.string(),
  /** Safe, human-readable message. Never contains credentials. */
  message: z.string(),
  retryable: z.boolean(),
});
export type AgentRunError = z.infer<typeof agentRunErrorSchema>;

export const agentRunUsageSchema = z.strictObject({
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  /** Null when no pricing is known for a model used. */
  estimatedCostUsd: z.number().nonnegative().nullable(),
});
export type AgentRunUsage = z.infer<typeof agentRunUsageSchema>;

export const planningRunInputSchema = z.strictObject({
  briefDocumentId: z.uuid(),
  /** Prior clarification rounds, oldest first. */
  clarificationRounds: z.array(
    z.strictObject({ requestDocumentId: z.uuid(), responseDocumentId: z.uuid() }),
  ),
  /** Present when the run revises a plan after a reviewer requested changes. */
  revision: z
    .strictObject({
      approvalId: z.uuid(),
      requirementsDocumentId: z.uuid(),
      planDocumentId: z.uuid(),
    })
    .optional(),
});
export type PlanningRunInput = z.infer<typeof planningRunInputSchema>;

export const agentRunSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  agentKey: z.string(),
  /** Task the run worked on (developer runs); null for planning runs. */
  taskId: z.uuid().nullable(),
  status: agentStatusSchema,
  outcome: agentRunOutcomeSchema.nullable(),
  provider: z.string(),
  model: z.string(),
  promptVersion: z.string().nullable(),
  correlationId: z.string().nullable(),
  input: z.union([planningRunInputSchema, developerRunInputSchema, qaRunInputSchema]),
  outputDocumentIds: z.array(z.uuid()),
  error: agentRunErrorSchema.nullable(),
  usage: agentRunUsageSchema,
  createdAt: z.iso.datetime({ offset: true }),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type AgentRun = z.infer<typeof agentRunSchema>;

export const documentMetadataSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  type: documentTypeSchema,
  title: z.string(),
  version: z.number().int().positive(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  agentRunId: z.uuid().nullable(),
  createdBy: z.strictObject({ type: actorTypeSchema, id: z.string() }),
  createdAt: z.iso.datetime({ offset: true }),
});
export type DocumentMetadata = z.infer<typeof documentMetadataSchema>;

export const documentWithContentSchema = documentMetadataSchema.extend({
  content: z.unknown(),
});
export type DocumentWithContent = z.infer<typeof documentWithContentSchema>;

export const listDocumentsQuerySchema = z.strictObject({
  type: documentTypeSchema.optional(),
});
