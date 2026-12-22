import {
  isTerminalAgentStatus,
  type AgentRun,
  type AgentStatus,
  type AgentSummary,
  type Task,
} from "@atlas/contracts";

import { statusTone, type Tone } from "../format.js";
import { workstationForAgent, type RoomId } from "./layout.js";

/**
 * What the office shows for each agent, derived only from persisted backend state (agent
 * definitions, agent runs, tasks). Animations are presentation: they never feed back into state
 * and are never evidence that work is happening (ARCHITECTURE.md §10.3).
 */

export const ANIMATION_CLIPS = [
  "idle",
  "thinking",
  "typing",
  "inspecting",
  "reading",
  "waiting",
  "concerned",
  "celebrate",
  "alert",
  "inactive",
] as const;
export type AnimationClipName = (typeof ANIMATION_CLIPS)[number];

/** ARCHITECTURE.md §10.3: canonical agent status → animation. */
export const STATUS_ANIMATION: Readonly<Record<AgentStatus, AnimationClipName>> = {
  idle: "idle",
  queued: "waiting",
  starting: "thinking",
  thinking: "thinking",
  planning: "thinking",
  working: "typing",
  testing: "inspecting",
  reviewing: "reading",
  waiting: "waiting",
  blocked: "concerned",
  completed: "celebrate",
  failed: "alert",
  cancelled: "idle",
  offline: "inactive",
};

/** How long a finished run's celebration or alert is shown before the avatar returns to idle. */
export const TRANSIENT_MS = 8_000;

export interface AgentPresence {
  agent: AgentSummary;
  /** Status the office shows: the active run's status, a just-finished run's, idle, or offline. */
  status: AgentStatus;
  clip: AnimationClipName;
  tone: Tone;
  /** Why the status is what it is, in words, for the profile panel and labels. */
  reason: string;
  workstationId: string | null;
  roomId: RoomId | null;
  /** Newest unfinished run; null when idle. */
  activeRun: AgentRun | null;
  activeRunCount: number;
  /** Run the status comes from (active run, or the just-finished one); null when idle. */
  run: AgentRun | null;
  task: Task | null;
  recentRuns: AgentRun[];
  /** When a transient (completed/failed) display ends; null otherwise. */
  transientUntil: number | null;
}

/**
 * Derive one agent's presence. `runs` is newest first (as the API returns them). Agents that
 * Atlas cannot execute yet are shown inactive unless the backend reports a run for them.
 */
export function derivePresence(
  agent: AgentSummary,
  runs: readonly AgentRun[],
  tasks: ReadonlyMap<string, Task>,
  now: number,
): AgentPresence {
  const active = runs.filter((r) => !isTerminalAgentStatus(r.status));
  const activeRun = active[0] ?? null;
  const latest = runs[0] ?? null;
  const workstation = workstationForAgent(agent.key);

  let status: AgentStatus = "idle";
  let run: AgentRun | null = null;
  let transientUntil: number | null = null;
  let reason = "No unfinished runs.";

  if (activeRun) {
    status = activeRun.status;
    run = activeRun;
    reason = active.length > 1 ? `${String(active.length)} unfinished runs.` : "Unfinished run.";
  } else if (latest && (latest.status === "completed" || latest.status === "failed")) {
    const endedAt = latest.endedAt ? Date.parse(latest.endedAt) : Number.NaN;
    if (Number.isFinite(endedAt) && now - endedAt < TRANSIENT_MS) {
      status = latest.status;
      run = latest;
      transientUntil = endedAt + TRANSIENT_MS;
      reason = latest.status === "completed" ? "Run just completed." : "Run just failed.";
    }
  }
  const inactive = !run && !agent.executionEnabled;
  if (inactive) {
    status = "offline";
    reason = "Not executable yet: Atlas does not run this role.";
  }

  return {
    agent,
    status,
    clip: STATUS_ANIMATION[status],
    // Not yet runnable is a fact about the role, not a fault: neutral, not red.
    tone: inactive ? "neutral" : statusTone(status),
    reason,
    workstationId: workstation?.id ?? null,
    roomId: workstation?.room ?? null,
    activeRun,
    activeRunCount: active.length,
    run,
    task: run?.taskId ? (tasks.get(run.taskId) ?? null) : null,
    recentRuns: runs.slice(0, 5),
    transientUntil,
  };
}

/** Earliest moment a presence changes without a new backend event (a transient ending). */
export function nextExpiry(presences: readonly AgentPresence[]): number | null {
  let next: number | null = null;
  for (const p of presences) {
    if (p.transientUntil !== null && (next === null || p.transientUntil < next))
      next = p.transientUntil;
  }
  return next;
}

/** Task ids worth fetching for the office: those of unfinished runs and each agent's latest run. */
export function taskIdsToLoad(runsByAgent: ReadonlyMap<string, readonly AgentRun[]>): string[] {
  const ids = new Set<string>();
  for (const runs of runsByAgent.values()) {
    for (const r of runs) {
      if (r.taskId && !isTerminalAgentStatus(r.status)) ids.add(r.taskId);
    }
    const latest = runs[0];
    if (latest?.taskId) ids.add(latest.taskId);
  }
  return [...ids];
}
