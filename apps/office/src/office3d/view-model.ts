import type { Tone } from "../format.js";
import { label } from "../format.js";
import { ROOMS, type RoomId } from "./layout.js";
import type { AgentPresence, AnimationClipName } from "./presence.js";

/**
 * What the 3D scene and floor plan draw, computed from presences. Free of three.js so the
 * dashboard bundle never pulls it in.
 */

export interface SceneAgent {
  key: string;
  name: string;
  workstationId: string;
  clip: AnimationClipName;
  tone: Tone;
  status: string;
  statusLabel: string;
  /** Second label line: current task, or why the agent is inactive. */
  detail: string | null;
  inactive: boolean;
  /** Shirt colour (sRGB hex). */
  color: number;
}

export interface SceneRoom {
  id: RoomId;
  name: string;
  /** Short indicator such as "2 active · 1 approval waiting"; null for none. */
  indicator: string | null;
}

/** One shirt colour per role, so agents are recognisable at a glance. */
export const ROLE_COLORS: Readonly<Record<string, number>> = {
  "project-manager": 0x3d5a80,
  "ui-ux-designer": 0xc8553d,
  "software-architect": 0x6a4c93,
  "full-stack-developer": 0x2a9d8f,
  "qa-engineer": 0xe0a526,
  "code-reviewer": 0x7d8597,
  "devops-engineer": 0x588157,
};
const DEFAULT_COLOR = 0x4a5568;

/** Second line under an agent's name: what it is working on, in words. */
export function presenceDetail(p: AgentPresence): string | null {
  if (p.status === "offline") return "not executable yet";
  if (!p.run) return null;
  if (p.task) return p.task.title;
  return p.run.taskId === null ? "project planning" : "task details unavailable";
}

export function toSceneAgent(p: AgentPresence): SceneAgent | null {
  if (!p.workstationId) return null;
  const more = p.activeRunCount > 1 ? ` (+${String(p.activeRunCount - 1)})` : "";
  return {
    key: p.agent.key,
    name: p.agent.displayName,
    workstationId: p.workstationId,
    clip: p.clip,
    tone: p.tone,
    status: p.status,
    statusLabel: label(p.status) + more,
    detail: presenceDetail(p),
    inactive: p.status === "offline",
    color: ROLE_COLORS[p.agent.key] ?? DEFAULT_COLOR,
  };
}

/** Task indicators per room: unfinished runs, plus approvals waiting in the executive office. */
export function roomSummaries(
  presences: readonly AgentPresence[],
  pendingApprovals: number,
): SceneRoom[] {
  return ROOMS.map((room) => {
    const active = presences
      .filter((p) => p.roomId === room.id)
      .reduce((sum, p) => sum + p.activeRunCount, 0);
    const parts: string[] = [];
    if (active > 0) parts.push(`${String(active)} active`);
    if (room.id === "executive" && pendingApprovals > 0)
      parts.push(
        `${String(pendingApprovals)} approval${pendingApprovals === 1 ? "" : "s"} waiting`,
      );
    return { id: room.id, name: room.name, indicator: parts.length ? parts.join(" · ") : null };
  });
}
