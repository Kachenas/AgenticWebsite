import { createHash } from "node:crypto";

import {
  TOOL_NAMES,
  type AgentDefinition,
  type CommandResult,
  type ToolCallStatus,
  type ToolErrorCode,
} from "@atlas/contracts";
import {
  countToolCalls,
  getWorkspace,
  recordAudit,
  recordToolCall,
  schema,
  type AtlasDatabase,
} from "@atlas/database";
import {
  ATTR,
  SpanStatusCode,
  activeTraceIds,
  atlasMetrics,
  context,
  withSpan,
  type Context,
} from "@atlas/observability";
import { WorkspaceError, WorkspaceOperationError, type WorkspaceSession } from "@atlas/workspace";
import { eq } from "drizzle-orm";
import type { z } from "zod";

import { redact, tail } from "./redact.js";
import { TOOL_SPECS, isImplementedTool, type ImplementedToolName } from "./specs.js";

/** Identity of the caller; checked against persisted state on every call. */
export interface ToolRunContext {
  projectId: string;
  taskId: string;
  agentRunId: string;
  agentId: string;
  workspaceId: string;
  correlationId: string;
  signal?: AbortSignal;
}

export type ToolResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: { code: ToolErrorCode; message: string } };

export interface AvailableTool {
  name: ImplementedToolName;
  description: string;
  input: z.ZodObject;
}

interface Outcome {
  status: ToolCallStatus;
  result: ToolResult;
  outputSummary: Record<string, unknown>;
}

const DENIED_CODES: ReadonlySet<ToolErrorCode> = new Set([
  "permission_denied",
  "requires_approval",
  "not_available",
  "limit_exceeded",
]);
const KNOWN_TOOLS: ReadonlySet<string> = new Set(TOOL_NAMES);

class ToolDenied extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function failure(code: ToolErrorCode, message: string): Outcome {
  return {
    status: DENIED_CODES.has(code) ? "denied" : "failed",
    result: { ok: false, error: { code, message } },
    outputSummary: {},
  };
}

function commandData(result: CommandResult): Record<string, unknown> {
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
  };
}

function commandSummary(result: CommandResult): Record<string, unknown> {
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    stdoutBytes: Buffer.byteLength(result.stdout),
    stderrBytes: Buffer.byteLength(result.stderr),
    truncated: result.stdoutTruncated || result.stderrTruncated,
    stdoutTail: tail(result.stdout),
    stderrTail: tail(result.stderr),
  };
}

function summariseInput(name: string, input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return {};
  const value = input as Record<string, unknown>;
  const text = (v: unknown, max = 300) =>
    typeof v === "string" ? redact(v.slice(0, max)) : undefined;
  switch (name) {
    case "workspace.write_file": {
      const content = typeof value["content"] === "string" ? value["content"] : "";
      return {
        path: text(value["path"]),
        bytes: Buffer.byteLength(content),
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    }
    case "workspace.apply_patch": {
      const patch = typeof value["patch"] === "string" ? value["patch"] : "";
      const files = [...patch.matchAll(/^\+\+\+ (?:b\/)?(.+)$/gm)].map((m) => m[1]).slice(0, 50);
      return { bytes: Buffer.byteLength(patch), files };
    }
    case "workspace.execute_command": {
      const command = Array.isArray(value["command"]) ? (value["command"] as unknown[]) : [];
      return {
        command: command.slice(0, 64).map((a) => text(a, 200) ?? null),
        cwd: text(value["cwd"]),
        timeoutSeconds: value["timeoutSeconds"],
      };
    }
    default: {
      const summary: Record<string, unknown> = {};
      for (const key of ["path", "script", "stat", "maxDepth"]) {
        if (key in value)
          summary[key] = typeof value[key] === "string" ? text(value[key]) : value[key];
      }
      return summary;
    }
  }
}

/**
 * Executes workspace tools for one agent run (AGENTS.md §5, ARCHITECTURE.md §11.3).
 *
 * Authorization is enforced here, against persisted state, on every call, never by the prompt:
 * the tool must be in the agent's allowlist and implemented; the run must be working on this
 * task; the task must be in progress and assigned to this agent; the workspace must be ready
 * and belong to the project; source-modifying tools need `canModifySource`; and the run's
 * tool-call limit must not be exhausted. Every call, allowed or denied, is recorded.
 */
export class ToolExecutor {
  private readonly allowed: ReadonlySet<string>;
  private readonly pending = new Set<Promise<ToolResult>>();
  /**
   * Trace context of the run that created this executor. Coding runtimes may call tools from
   * their own callbacks (outside the run's async context), so tool spans parent to this.
   */
  private readonly traceContext: Context = context.active();

  constructor(
    private readonly db: AtlasDatabase,
    private readonly definition: AgentDefinition,
    private readonly session: WorkspaceSession,
    private readonly context: ToolRunContext,
  ) {
    this.allowed = new Set(definition.allowedTools);
  }

  /** Tools this agent may be offered: in its allowlist and implemented. */
  available(): AvailableTool[] {
    return Object.entries(TOOL_SPECS)
      .filter(([name]) => this.allowed.has(name))
      .map(([name, spec]) => ({
        name: name as ImplementedToolName,
        description: spec.description,
        input: spec.input,
      }));
  }

  /** Call a tool. Tracked so cleanup can wait for in-flight calls (see `idle`). */
  call(name: string, rawInput: unknown): Promise<ToolResult> {
    const promise = this.invoke(name, rawInput);
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => undefined);
    return promise;
  }

  /**
   * Resolve once every in-flight call has finished (including its own cleanup, such as killing
   * an aborted command), or after `timeoutMs`.
   */
  async idle(timeoutMs = 15_000): Promise<void> {
    if (this.pending.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.pending]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }

  private invoke(name: string, rawInput: unknown): Promise<ToolResult> {
    return withSpan(
      `tool ${name.slice(0, 100)}`,
      {
        parent: this.traceContext,
        attributes: {
          [ATTR.toolName]: name.slice(0, 100),
          [ATTR.projectId]: this.context.projectId,
          [ATTR.taskId]: this.context.taskId,
          [ATTR.agentRunId]: this.context.agentRunId,
          [ATTR.agentKey]: this.definition.key,
          [ATTR.correlationId]: this.context.correlationId,
        },
      },
      async (span) => {
        const { result, status, durationMs } = await this.invokeTraced(name, rawInput);
        span.setAttribute(ATTR.status, status);
        if (status === "failed") span.setStatus({ code: SpanStatusCode.ERROR });
        atlasMetrics().toolCall(name.slice(0, 100), status, durationMs);
        return result;
      },
    );
  }

  private async invokeTraced(
    name: string,
    rawInput: unknown,
  ): Promise<{ result: ToolResult; status: ToolCallStatus; durationMs: number }> {
    const startedAt = new Date();
    const started = performance.now();
    let outcome: Outcome;
    try {
      await this.authorize(name);
      const spec = TOOL_SPECS[name as ImplementedToolName];
      const parsed = spec.input.safeParse(rawInput);
      outcome = parsed.success
        ? await this.dispatch(name as ImplementedToolName, parsed.data)
        : failure(
            "invalid_input",
            parsed.error.issues
              .slice(0, 5)
              .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
              .join("; "),
          );
    } catch (error) {
      outcome = this.mapError(error);
    }

    // Fail closed: a call that cannot be recorded is not reported as successful.
    const durationMs = Math.round(performance.now() - started);
    const ids = activeTraceIds();
    await recordToolCall(this.db, {
      projectId: this.context.projectId,
      agentRunId: this.context.agentRunId,
      taskId: this.context.taskId,
      workspaceId: this.context.workspaceId,
      toolName: name.slice(0, 100),
      status: outcome.status,
      inputSummary: summariseInput(name, rawInput),
      outputSummary: outcome.outputSummary,
      error: outcome.result.ok ? null : outcome.result.error,
      durationMs,
      correlationId: this.context.correlationId,
      traceId: ids?.traceId ?? null,
      spanId: ids?.spanId ?? null,
      startedAt,
    });
    return { result: outcome.result, status: outcome.status, durationMs };
  }

  private async authorize(name: string): Promise<void> {
    if (this.context.signal?.aborted) throw new ToolDenied("cancelled", "The run was cancelled");
    if (!KNOWN_TOOLS.has(name)) throw new ToolDenied("not_available", `Unknown tool ${name}`);
    if (!this.allowed.has(name)) {
      throw new ToolDenied(
        "permission_denied",
        `${this.definition.key} is not allowed to use ${name}`,
      );
    }
    if (!isImplementedTool(name))
      throw new ToolDenied("not_available", `${name} is not available yet`);
    if (TOOL_SPECS[name].modifiesSource && !this.definition.canModifySource) {
      throw new ToolDenied("permission_denied", `${this.definition.key} may not modify source`);
    }

    const { agentRuns, tasks } = schema;
    const [state] = await this.db
      .select({
        runStatus: agentRuns.status,
        runAgentId: agentRuns.agentId,
        runTaskId: agentRuns.taskId,
        runProjectId: agentRuns.projectId,
        taskStatus: tasks.status,
        taskAgentId: tasks.assignedAgentId,
        taskProjectId: tasks.projectId,
      })
      .from(agentRuns)
      .innerJoin(tasks, eq(tasks.id, agentRuns.taskId))
      .where(eq(agentRuns.id, this.context.agentRunId))
      .limit(1);
    const ctx = this.context;
    if (
      state?.runStatus !== "working" ||
      state.runAgentId !== ctx.agentId ||
      state.runTaskId !== ctx.taskId ||
      state.runProjectId !== ctx.projectId
    ) {
      throw new ToolDenied("permission_denied", "The agent run is not active on this task");
    }
    if (
      state.taskStatus !== "in_progress" ||
      state.taskAgentId !== ctx.agentId ||
      state.taskProjectId !== ctx.projectId
    ) {
      throw new ToolDenied("permission_denied", "The task is not in progress for this agent");
    }
    const workspace = await getWorkspace(this.db, ctx.workspaceId);
    if (workspace?.projectId !== ctx.projectId || workspace.status !== "ready") {
      throw new ToolDenied("permission_denied", "The workspace is not ready for this project");
    }
    const used = await countToolCalls(this.db, ctx.agentRunId);
    if (used >= this.definition.limits.maxToolCalls) {
      throw new ToolDenied(
        "limit_exceeded",
        `Tool call limit of ${String(this.definition.limits.maxToolCalls)} reached`,
      );
    }
  }

  private async dispatch(name: ImplementedToolName, input: unknown): Promise<Outcome> {
    const s = this.session;
    const ok = (
      data: Record<string, unknown>,
      outputSummary: Record<string, unknown>,
    ): Outcome => ({
      status: "succeeded",
      result: { ok: true, data },
      outputSummary,
    });

    switch (name) {
      case "workspace.list_files": {
        const { path, maxDepth } = input as { path?: string; maxDepth?: number };
        const listing = await s.listFiles(path ?? ".", maxDepth ? { maxDepth } : {});
        return ok(listing, { entries: listing.entries.length, truncated: listing.truncated });
      }
      case "workspace.read_file": {
        const { path } = input as { path: string };
        const file = await s.readFile(path);
        return ok(file, {
          sizeBytes: file.sizeBytes,
          truncated: file.truncated,
          binary: file.binary,
        });
      }
      case "workspace.write_file": {
        const { path, content } = input as { path: string; content: string };
        const written = await s.writeFile(path, content);
        return ok(written, written);
      }
      case "workspace.apply_patch": {
        const { patch } = input as { patch: string };
        const applied = await s.applyPatch(patch);
        if (!applied.applied)
          return {
            ...failure("tool_error", `Patch did not apply: ${applied.message}`),
            outputSummary: { applied: false },
          };
        return ok(applied, { applied: true });
      }
      case "workspace.execute_command":
      case "workspace.run_tests": {
        let argv: string[];
        let cwd: string | undefined;
        let timeoutSeconds: number | undefined;
        if (name === "workspace.run_tests") {
          const script = (input as { script?: string }).script ?? "test";
          argv = script === "test" ? ["npm", "test"] : ["npm", "run", script];
        } else {
          ({
            command: argv,
            cwd,
            timeoutSeconds,
          } = input as {
            command: string[];
            cwd?: string;
            timeoutSeconds?: number;
          });
        }
        const outcome = await s.runAgentCommand(argv, {
          ...(cwd === undefined ? {} : { cwd }),
          ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
          ...(this.context.signal ? { signal: this.context.signal } : {}),
        });
        if (!("result" in outcome)) {
          const { decision } = outcome;
          if (decision.decision === "requires_approval") {
            await recordAudit(this.db, {
              projectId: this.context.projectId,
              actor: { type: "agent", id: this.definition.key },
              action: "workspace.command_requires_approval",
              targetType: "task",
              targetId: this.context.taskId,
              metadata: {
                approvalAction: decision.action,
                command: argv.slice(0, 8).map((a) => redact(a.slice(0, 100))),
              },
              correlationId: this.context.correlationId,
            });
            return failure("requires_approval", decision.reason);
          }
          return failure("permission_denied", decision.reason);
        }
        if (outcome.result.cancelled) return failure("cancelled", "The command was cancelled");
        return ok(commandData(outcome.result), commandSummary(outcome.result));
      }
      case "workspace.git_status": {
        const result = await s.gitStatus();
        return ok(commandData(result), {
          exitCode: result.exitCode,
          lines: result.stdout.split("\n").filter(Boolean).length,
        });
      }
      case "workspace.git_diff": {
        const { stat } = input as { stat?: boolean };
        const result = await s.gitDiff(stat ? { stat: true } : {});
        return ok(commandData(result), {
          exitCode: result.exitCode,
          bytes: Buffer.byteLength(result.stdout),
          truncated: result.stdoutTruncated,
        });
      }
      default:
        return failure("not_available", "Tool is not available");
    }
  }

  private mapError(error: unknown): Outcome {
    if (error instanceof ToolDenied) return failure(error.code, error.message);
    if (error instanceof WorkspaceOperationError) return failure(error.code, error.message);
    if (error instanceof WorkspaceError) {
      const code: ToolErrorCode =
        error.code === "workspace_unavailable" ||
        error.code === "timeout" ||
        error.code === "cancelled"
          ? error.code
          : error.code === "invalid_input"
            ? "invalid_input"
            : "tool_error";
      return failure(code, error.message);
    }
    return failure("tool_error", "The tool failed unexpectedly");
  }
}
