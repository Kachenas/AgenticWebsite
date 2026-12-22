import type { AgentRoleKey } from "@atlas/contracts";

/**
 * The office floor plan (ARCHITECTURE.md §10.2): rooms, workstations, and which agent role works
 * where. This is data only. The office GLB is generated from it (`assets.ts`), and the runtime
 * places avatars at the GLB's workstation anchors, so a hand-made GLB can replace the generated
 * one as long as it keeps the anchor names.
 *
 * Coordinates are metres on the floor plane: x grows east, z grows south, y is up.
 */

export const ROOM_IDS = ["executive", "design", "engineering", "meeting", "qa", "devops"] as const;
export type RoomId = (typeof ROOM_IDS)[number];

export interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface Room {
  id: RoomId;
  name: string;
  /** What the room is for, shown in the floor plan and room navigation. */
  purpose: string;
  bounds: Bounds;
  /** Floor colour (sRGB hex). */
  floor: number;
}

export interface Workstation {
  id: string;
  room: RoomId;
  /** Where a seated avatar sits (the chair). */
  x: number;
  z: number;
  /** Rotation about y; the avatar and its desk face local +z rotated by this angle. */
  facing: number;
}

const ROOM_SIZE = 8;
const room = (
  id: RoomId,
  name: string,
  purpose: string,
  col: number,
  row: number,
  floor: number,
): Room => ({
  id,
  name,
  purpose,
  bounds: {
    minX: -12 + col * ROOM_SIZE,
    maxX: -12 + (col + 1) * ROOM_SIZE,
    minZ: -8 + row * ROOM_SIZE,
    maxZ: -8 + (row + 1) * ROOM_SIZE,
  },
  floor,
});

export const ROOMS: readonly Room[] = [
  room("executive", "Executive office", "Project management and human approvals", 0, 0, 0xd9cdb8),
  room("design", "Design studio", "UI/UX design", 1, 0, 0xe3d3dc),
  room("engineering", "Engineering room", "Architecture and development", 2, 0, 0xc9d3e3),
  room("meeting", "Meeting room", "Collaboration and reviews", 0, 1, 0xd6d9cc),
  room("qa", "QA lab", "Testing and code review", 1, 1, 0xcfe0d2),
  room("devops", "DevOps area", "Builds and infrastructure", 2, 1, 0xdcd6c8),
];

/** Facing directions: 0 looks south (+z), π looks north. */
const NORTH = Math.PI;
const SOUTH = 0;

export const WORKSTATIONS: readonly Workstation[] = [
  { id: "pm", room: "executive", x: -8, z: -3, facing: NORTH },
  { id: "designer", room: "design", x: 0, z: -3, facing: NORTH },
  { id: "architect", room: "engineering", x: 6, z: -3, facing: NORTH },
  { id: "developer", room: "engineering", x: 10, z: -3, facing: NORTH },
  { id: "engineering-3", room: "engineering", x: 8, z: -6, facing: SOUTH },
  { id: "qa", room: "qa", x: -2, z: 5, facing: NORTH },
  { id: "reviewer", room: "qa", x: 2, z: 5, facing: NORTH },
  { id: "devops", room: "devops", x: 8, z: 5, facing: NORTH },
];

/** Where each role works. Roles share a room where §10.2 says so (QA and review). */
export const ROLE_WORKSTATION: Readonly<Record<AgentRoleKey, string>> = {
  "project-manager": "pm",
  "ui-ux-designer": "designer",
  "software-architect": "architect",
  "full-stack-developer": "developer",
  "qa-engineer": "qa",
  "code-reviewer": "reviewer",
  "devops-engineer": "devops",
};

/** Meeting table centre (the meeting room has no workstation). */
export const MEETING_TABLE = { x: -8, z: 4 };

/** Wall height: low partitions keep every room visible from the isometric camera. */
export const WALL_HEIGHT = 0.9;
export const OUTER_WALL_HEIGHT = 2.4;

export const OFFICE_BOUNDS: Bounds = { minX: -12, maxX: 12, minZ: -8, maxZ: 8 };

/** Node name of a workstation anchor in the office GLB. Names avoid `.:/[]`, which glTF loaders strip. */
export const workstationNode = (id: string): string => `Workstation_${id}`;
export const roomNode = (id: RoomId): string => `Room_${id}`;

export function roomById(id: RoomId): Room {
  const found = ROOMS.find((r) => r.id === id);
  if (!found) throw new Error(`Unknown room ${id}`);
  return found;
}

export function workstationById(id: string): Workstation | undefined {
  return WORKSTATIONS.find((w) => w.id === id);
}

/** Workstation for an agent key; unknown keys get none (shown in the roster only). */
export function workstationForAgent(agentKey: string): Workstation | undefined {
  const id = (ROLE_WORKSTATION as Record<string, string | undefined>)[agentKey];
  return id === undefined ? undefined : workstationById(id);
}

export function contains(bounds: Bounds, x: number, z: number, margin = 0): boolean {
  return (
    x >= bounds.minX + margin &&
    x <= bounds.maxX - margin &&
    z >= bounds.minZ + margin &&
    z <= bounds.maxZ - margin
  );
}
