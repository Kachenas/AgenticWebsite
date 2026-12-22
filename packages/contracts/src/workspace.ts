import { z } from "zod";

import { agentRunErrorSchema } from "./planning.js";

/**
 * Workspaces, command execution, and tool calls (Phase 5, ADR-009; ARCHITECTURE.md §4.6, §11).
 */

/**
 * - `provisioning`: row created, container being started.
 * - `ready`: container running; commands can execute.
 * - `stopped`: container gone or stopped (e.g. after a restart); files are kept and the
 *   container is recreated on demand.
 * - `destroyed`: container removed by request; files are kept (deleting them is a separate,
 *   approval-gated operation).
 * - `failed`: provisioning failed; see `lastError`.
 */
export const WORKSPACE_STATUSES = [
  "provisioning",
  "ready",
  "stopped",
  "destroyed",
  "failed",
] as const;
export const workspaceStatusSchema = z.enum(WORKSPACE_STATUSES);
export type WorkspaceStatus = z.infer<typeof workspaceStatusSchema>;

/** A workspace that still holds (or can recreate) a container for its project. */
export const LIVE_WORKSPACE_STATUSES = ["provisioning", "ready", "stopped"] as const;

export const workspaceResourceLimitsSchema = z.strictObject({
  cpus: z.number().positive().max(16),
  memoryMb: z.number().int().min(128).max(65_536),
  pidsLimit: z.number().int().min(16).max(4_096),
  /** Size of the writable /tmp tmpfs. */
  tmpfsMb: z.number().int().min(16).max(8_192),
  /** Soft quota on the workspace directory, checked before writes and after commands. */
  diskLimitMb: z.number().int().min(64).max(102_400),
  /** Upper bound on any single command's wall-clock time. */
  maxCommandSeconds: z.number().int().min(1).max(7_200),
  /** Bytes kept per stream (stdout/stderr) of a command; the rest is dropped and flagged. */
  maxOutputBytes: z
    .number()
    .int()
    .min(1_024)
    .max(4 * 1024 * 1024),
});
export type WorkspaceResourceLimits = z.infer<typeof workspaceResourceLimitsSchema>;

export const workspaceSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  provider: z.string(),
  externalId: z.string().nullable(),
  status: workspaceStatusSchema,
  image: z.string(),
  networkPolicy: z.literal("none"),
  resourceLimits: workspaceResourceLimitsSchema,
  lastError: agentRunErrorSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  destroyedAt: z.iso.datetime().nullable(),
  /** When the workspace's files were deleted (owner-confirmed purge); null while they exist. */
  filesPurgedAt: z.iso.datetime().nullable(),
});
export type Workspace = z.infer<typeof workspaceSchema>;

/** `POST /workspaces/:workspaceId/purge`: type the workspace id to confirm (irreversible). */
export const purgeWorkspaceInputSchema = z.strictObject({ confirm: z.uuid() });
export type PurgeWorkspaceInput = z.infer<typeof purgeWorkspaceInputSchema>;

export const workspaceRuntimeStateSchema = z.enum(["running", "stopped", "missing"]);
export type WorkspaceRuntimeState = z.infer<typeof workspaceRuntimeStateSchema>;

/** `GET /workspaces/:workspaceId`: the persisted record plus live container state. */
export const workspaceDetailSchema = workspaceSchema.extend({
  runtime: z.strictObject({
    state: workspaceRuntimeStateSchema,
    diskUsageBytes: z.number().int().nonnegative().nullable(),
  }),
});
export type WorkspaceDetail = z.infer<typeof workspaceDetailSchema>;

export const workspaceIdParamsSchema = z.strictObject({ workspaceId: z.uuid() });

/** Result of a command run inside a workspace. Output is bounded and flagged when truncated. */
export const commandResultSchema = z.strictObject({
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  durationMs: z.number().int().nonnegative(),
});
export type CommandResult = z.infer<typeof commandResultSchema>;

// ------------------------------------------------------------------ tool calls

/**
 * - `succeeded`: the tool ran (a command with a non-zero exit code still "succeeded" as a call).
 * - `failed`: the tool ran into an error (invalid path, I/O, timeout).
 * - `denied`: authorization or command policy refused the call before it ran.
 */
export const TOOL_CALL_STATUSES = ["succeeded", "failed", "denied"] as const;
export const toolCallStatusSchema = z.enum(TOOL_CALL_STATUSES);
export type ToolCallStatus = z.infer<typeof toolCallStatusSchema>;

export const TOOL_ERROR_CODES = [
  "permission_denied",
  "requires_approval",
  "not_available",
  "invalid_input",
  "invalid_path",
  "outside_workspace",
  "not_found",
  "too_large",
  "limit_exceeded",
  "workspace_unavailable",
  "timeout",
  "cancelled",
  "tool_error",
] as const;
export const toolErrorCodeSchema = z.enum(TOOL_ERROR_CODES);
export type ToolErrorCode = z.infer<typeof toolErrorCodeSchema>;

export const toolCallSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  agentRunId: z.uuid(),
  taskId: z.uuid().nullable(),
  workspaceId: z.uuid().nullable(),
  /** Requested tool name; may be unknown when an agent asked for a tool that does not exist. */
  toolName: z.string().max(100),
  status: toolCallStatusSchema,
  /** Compact, redacted summary of the input (never full file contents). */
  inputSummary: z.record(z.string(), z.unknown()),
  outputSummary: z.record(z.string(), z.unknown()),
  error: z.strictObject({ code: toolErrorCodeSchema, message: z.string() }).nullable(),
  durationMs: z.number().int().nonnegative(),
  sequence: z.number().int(),
  startedAt: z.iso.datetime(),
});
export type ToolCall = z.infer<typeof toolCallSchema>;

/** `POST /tasks/:taskId/execute` response. */
export const taskExecutionSchema = z.strictObject({
  agentRunId: z.uuid(),
  taskId: z.uuid(),
  workspaceId: z.uuid().nullable(),
  status: z.string(),
});
export type TaskExecution = z.infer<typeof taskExecutionSchema>;

// ------------------------------------------------------------------ workers and jobs (ADR-017)

/** Work a worker can execute. Each kind has its own queue; a worker consumes only its kinds. */
export const EXECUTION_JOB_KINDS = ["developer_run", "qa_run", "delivery_build"] as const;
export const executionJobKindSchema = z.enum(EXECUTION_JOB_KINDS);
export type ExecutionJobKind = z.infer<typeof executionJobKindSchema>;

/**
 * A queued job carries references only. It grants nothing: the worker re-reads the run or
 * delivery and executes it only if its persisted state allows (queued, not cancelled).
 */
export const executionJobSchema = z.strictObject({
  kind: executionJobKindSchema,
  /** Agent run id (developer_run, qa_run) or delivery id (delivery_build). */
  id: z.uuid(),
  correlationId: z.string().max(200),
});
export type ExecutionJob = z.infer<typeof executionJobSchema>;

/**
 * - `active`: consuming jobs.
 * - `draining`: finishing current jobs, taking no new ones (shutdown).
 * - `disabled`: refused by the owner; takes no jobs until re-enabled.
 * - `stopped`: exited cleanly.
 */
export const WORKER_STATUSES = ["active", "draining", "disabled", "stopped"] as const;
export const workerStatusSchema = z.enum(WORKER_STATUSES);
export type WorkerStatus = z.infer<typeof workerStatusSchema>;

export const workerSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  host: z.string(),
  version: z.string(),
  capabilities: z.array(executionJobKindSchema),
  status: workerStatusSchema,
  /** Derived from `lastSeenAt` and the heartbeat interval. */
  freshness: z.enum(["fresh", "stale"]),
  activeJobs: z.number().int().nonnegative(),
  registeredAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
});
export type Worker = z.infer<typeof workerSchema>;

/** `PUT /workers/:workerId/status` (owner only, audited). */
export const setWorkerStatusInputSchema = z.strictObject({
  status: z.enum(["active", "disabled"]),
});
export const workerIdParamsSchema = z.strictObject({ workerId: z.string().min(1).max(100) });
