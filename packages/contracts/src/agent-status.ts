import { z } from "zod";

/**
 * Canonical agent status vocabulary (ARCHITECTURE.md §5).
 *
 * This is the backend source of truth. UI animation names are a separate
 * presentation mapping and must never be used as evidence of agent state.
 */
export const AGENT_STATUSES = [
  "idle",
  "queued",
  "starting",
  "thinking",
  "planning",
  "working",
  "testing",
  "reviewing",
  "waiting",
  "blocked",
  "completed",
  "failed",
  "cancelled",
  "offline",
] as const;

export const agentStatusSchema = z.enum(AGENT_STATUSES);

export type AgentStatus = z.infer<typeof agentStatusSchema>;

/** Statuses after which a single agent run cannot continue. */
export const TERMINAL_AGENT_STATUSES = [
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly AgentStatus[];

const terminalStatuses: ReadonlySet<AgentStatus> = new Set(TERMINAL_AGENT_STATUSES);

export function isTerminalAgentStatus(status: AgentStatus): boolean {
  return terminalStatuses.has(status);
}
