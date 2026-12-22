/**
 * Span and log attribute names that tie telemetry to Atlas records (ARCHITECTURE.md §13).
 * Every span about a project, workflow, task, agent run, or tool call carries the matching ids,
 * so a task can be followed across the API, workflow, agent, and tool calls.
 */
export const ATTR = {
  projectId: "atlas.project_id",
  workflowRunId: "atlas.workflow_run_id",
  taskId: "atlas.task_id",
  agentRunId: "atlas.agent_run_id",
  agentKey: "atlas.agent_key",
  toolName: "atlas.tool_name",
  toolCallId: "atlas.tool_call_id",
  correlationId: "atlas.correlation_id",
  component: "atlas.component",
  status: "atlas.status",
  outcome: "atlas.outcome",
  model: "gen_ai.request.model",
  provider: "gen_ai.system",
  inputTokens: "gen_ai.usage.input_tokens",
  outputTokens: "gen_ai.usage.output_tokens",
  costUsd: "atlas.cost_usd",
  httpMethod: "http.request.method",
  httpRoute: "http.route",
  httpStatus: "http.response.status_code",
} as const;

/** Components that report heartbeats and tag their spans. */
export const COMPONENTS = {
  api: "api",
  workflowEngine: "workflow-engine",
  realtime: "realtime-publisher",
  developer: "developer-executor",
  qa: "qa-executor",
  monitor: "run-monitor",
  factory: "website-factory",
  worker: "execution-worker",
  workspaceHost: "workspace-host",
} as const;
export type ComponentName = (typeof COMPONENTS)[keyof typeof COMPONENTS];
