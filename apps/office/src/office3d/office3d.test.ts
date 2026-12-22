import {
  AGENT_ROLE_KEYS,
  AGENT_STATUSES,
  type AgentRun,
  type AgentStatus,
  type AgentSummary,
  type Task,
} from "@atlas/contracts";
import {
  AnimationMixer,
  BoxGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  SkinnedMesh,
  Vector3,
} from "three";
import { describe, expect, it } from "vitest";

import { RIG_JOINTS, buildAvatarClips, buildAvatarRig } from "./avatar.js";
import {
  MAX_HALF_HEIGHT,
  MIN_HALF_HEIGHT,
  blendFraming,
  cameraBasis,
  frameBounds,
} from "./camera.js";
import { buildOfficeEnvironment } from "./environment.js";
import { instanceRepeatedMeshes } from "./instancing.js";
import {
  OFFICE_BOUNDS,
  ROLE_WORKSTATION,
  ROOMS,
  WORKSTATIONS,
  contains,
  roomById,
  workstationForAgent,
} from "./layout.js";
import { FrameStats } from "./perf.js";
import {
  ANIMATION_CLIPS,
  STATUS_ANIMATION,
  TRANSIENT_MS,
  derivePresence,
  nextExpiry,
  taskIdsToLoad,
} from "./presence.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const TASK = "00000000-0000-4000-8000-000000000001";

const agent = (key: string, executionEnabled = true): AgentSummary =>
  ({
    id: null,
    key,
    displayName: key,
    role: "role",
    version: "1.0.0",
    promptVersion: "p1",
    provider: "fake",
    model: "m",
    inputSchemaId: "i",
    outputSchemaId: "o",
    allowedTools: [],
    permissionPolicyId: "p",
    executionEnabled,
  }) as unknown as AgentSummary;

let seq = 0;
const run = (status: AgentStatus, extra: Partial<AgentRun> = {}): AgentRun =>
  ({
    id: `00000000-0000-4000-8000-1000000000${String(++seq).padStart(2, "0")}`,
    projectId: PROJECT,
    agentKey: "full-stack-developer",
    taskId: TASK,
    status,
    outcome: null,
    createdAt: new Date(NOW - 60_000).toISOString(),
    startedAt: new Date(NOW - 60_000).toISOString(),
    endedAt: null,
    ...extra,
  }) as AgentRun;

const task = { id: TASK, title: "Build the booking form", status: "in_progress" } as Task;
const tasks = new Map([[TASK, task]]);

describe("office layout", () => {
  it("gives every agent role a workstation inside its room", () => {
    for (const role of AGENT_ROLE_KEYS) {
      const ws = workstationForAgent(role);
      expect(ws, role).toBeDefined();
      if (!ws) continue;
      expect(contains(roomById(ws.room).bounds, ws.x, ws.z, 0.5)).toBe(true);
    }
    expect(new Set(Object.values(ROLE_WORKSTATION)).size).toBe(AGENT_ROLE_KEYS.length);
    expect(workstationForAgent("unknown-agent")).toBeUndefined();
  });

  it("places roles in the rooms ARCHITECTURE.md §10.2 describes", () => {
    const room = (key: string) => workstationForAgent(key)?.room;
    expect(room("project-manager")).toBe("executive");
    expect(room("ui-ux-designer")).toBe("design");
    expect(room("full-stack-developer")).toBe("engineering");
    expect(room("qa-engineer")).toBe("qa");
    expect(room("code-reviewer")).toBe("qa");
    expect(room("devops-engineer")).toBe("devops");
  });

  it("keeps rooms inside the office without overlapping, and desks inside their rooms", () => {
    for (const r of ROOMS) {
      expect(contains(OFFICE_BOUNDS, r.bounds.minX, r.bounds.minZ)).toBe(true);
      expect(contains(OFFICE_BOUNDS, r.bounds.maxX, r.bounds.maxZ)).toBe(true);
    }
    const area = ROOMS.reduce(
      (sum, r) => sum + (r.bounds.maxX - r.bounds.minX) * (r.bounds.maxZ - r.bounds.minZ),
      0,
    );
    expect(area).toBe(
      (OFFICE_BOUNDS.maxX - OFFICE_BOUNDS.minX) * (OFFICE_BOUNDS.maxZ - OFFICE_BOUNDS.minZ),
    );
    for (const ws of WORKSTATIONS) {
      const deskX = ws.x + Math.sin(ws.facing) * 1.15;
      const deskZ = ws.z + Math.cos(ws.facing) * 1.15;
      expect(contains(roomById(ws.room).bounds, deskX, deskZ, 0.2), ws.id).toBe(true);
    }
  });
});

describe("presence (state comes only from backend runs)", () => {
  it("maps every canonical status to an existing animation clip", () => {
    for (const status of AGENT_STATUSES) {
      expect(ANIMATION_CLIPS).toContain(STATUS_ANIMATION[status]);
    }
    expect(STATUS_ANIMATION.working).toBe("typing");
    expect(STATUS_ANIMATION.testing).toBe("inspecting");
    expect(STATUS_ANIMATION.reviewing).toBe("reading");
    expect(STATUS_ANIMATION.blocked).toBe("concerned");
    expect(STATUS_ANIMATION.offline).toBe("inactive");
  });

  it("is idle with no runs, and shows the newest unfinished run otherwise", () => {
    const dev = agent("full-stack-developer");
    expect(derivePresence(dev, [], tasks, NOW)).toMatchObject({
      status: "idle",
      clip: "idle",
      run: null,
      task: null,
      roomId: "engineering",
      workstationId: "developer",
    });

    const newer = run("working");
    const older = run("waiting");
    const p = derivePresence(dev, [newer, older, run("completed")], tasks, NOW);
    expect(p).toMatchObject({ status: "working", clip: "typing", tone: "busy", activeRunCount: 2 });
    expect(p.run?.id).toBe(newer.id);
    expect(p.task?.title).toBe("Build the booking form");
  });

  it("celebrates or alerts briefly after a run ends, then returns to idle", () => {
    const dev = agent("full-stack-developer");
    const ended = new Date(NOW - 2_000).toISOString();
    const done = derivePresence(dev, [run("completed", { endedAt: ended })], tasks, NOW);
    expect(done).toMatchObject({ status: "completed", clip: "celebrate" });
    expect(done.transientUntil).toBe(NOW - 2_000 + TRANSIENT_MS);

    const failed = derivePresence(dev, [run("failed", { endedAt: ended })], tasks, NOW);
    expect(failed).toMatchObject({ status: "failed", clip: "alert", tone: "bad" });

    const later = NOW + TRANSIENT_MS;
    expect(derivePresence(dev, [run("completed", { endedAt: ended })], tasks, later)).toMatchObject(
      {
        status: "idle",
        clip: "idle",
        transientUntil: null,
      },
    );
    expect(nextExpiry([done, failed])).toBe(done.transientUntil);
    // Cancelled runs are not celebrated.
    expect(derivePresence(dev, [run("cancelled", { endedAt: ended })], tasks, NOW).status).toBe(
      "idle",
    );
  });

  it("shows roles Atlas cannot run yet as inactive, unless the backend reports a run", () => {
    const designer = agent("ui-ux-designer", false);
    expect(derivePresence(designer, [], tasks, NOW)).toMatchObject({
      status: "offline",
      clip: "inactive",
      tone: "neutral",
    });
    expect(derivePresence(designer, [run("thinking")], tasks, NOW).status).toBe("thinking");
  });

  it("loads only the tasks the office shows", () => {
    const a = run("working", { taskId: "00000000-0000-4000-8000-00000000000a" });
    const b = run("completed", { taskId: "00000000-0000-4000-8000-00000000000b" });
    const c = run("completed", { taskId: "00000000-0000-4000-8000-00000000000c" });
    const ids = taskIdsToLoad(
      new Map([
        ["dev", [a, b]],
        ["qa", [c, run("failed", { taskId: null })]],
      ]),
    );
    expect(ids.sort()).toEqual([a.taskId, c.taskId].sort());
  });
});

describe("avatar rig and clips", () => {
  it("has every joint and a valid clip per animation state that moves the rig", () => {
    const rig = buildAvatarRig();
    for (const joint of RIG_JOINTS) expect(rig.getObjectByName(joint), joint).toBeDefined();
    // One skinned mesh on the rig: two draw calls (body + per-agent shirt), however many parts.
    const skinned = rig.children.filter((o): o is SkinnedMesh => o instanceof SkinnedMesh);
    expect(skinned).toHaveLength(1);
    expect(skinned[0]!.geometry.groups).toHaveLength(2);
    expect(skinned[0]!.skeleton.bones.map((b) => b.name)).toEqual([...RIG_JOINTS]);
    const clips = buildAvatarClips();
    expect(clips.map((c) => c.name)).toEqual([...ANIMATION_CLIPS]);
    for (const clip of clips) {
      expect(clip.validate()).toBe(true);
      // Every clip drives every joint, so cross-fades never leave a joint behind.
      expect(clip.tracks.map((t) => t.name.split(".")[0])).toEqual(
        expect.arrayContaining([...RIG_JOINTS]),
      );
    }

    const mixer = new AnimationMixer(rig);
    const typing = clips.find((c) => c.name === "typing");
    const celebrate = clips.find((c) => c.name === "celebrate");
    if (!typing || !celebrate) throw new Error("missing clips");
    const arm = rig.getObjectByName("ArmR");
    mixer.clipAction(typing).play();
    mixer.update(0.1);
    const typingPose = new Quaternion().copy(arm?.quaternion ?? new Quaternion());
    mixer.stopAllAction();
    mixer.clipAction(celebrate).play();
    mixer.update(0.1);
    expect(arm?.quaternion.angleTo(typingPose)).toBeGreaterThan(1);
  });
});

describe("environment and instancing", () => {
  it("draws repeated furniture with far fewer meshes", () => {
    const office = buildOfficeEnvironment();
    const count = (root: Group) => {
      let meshes = 0;
      root.traverse((o) => {
        if (o instanceof Mesh) meshes += 1;
      });
      return meshes;
    };
    const before = count(office);
    const groups = instanceRepeatedMeshes(office);
    const after = count(office);
    expect(groups).toBeGreaterThan(3);
    expect(after).toBeLessThan(before / 3);
    // Anchors survive instancing, so avatars can still be placed.
    for (const ws of WORKSTATIONS)
      expect(office.getObjectByName(`Workstation_${ws.id}`)).toBeDefined();
  });

  it("keeps each instance where the original mesh was", () => {
    const root = new Group();
    const geometry = new BoxGeometry();
    const material = new MeshBasicMaterial();
    const parent = new Group();
    parent.position.set(5, 0, 0);
    parent.rotation.y = Math.PI / 2;
    root.add(parent);
    for (let i = 0; i < 3; i++) {
      const mesh = new Mesh(geometry, material);
      mesh.position.set(0, 0, i);
      parent.add(mesh);
    }
    expect(instanceRepeatedMeshes(root)).toBe(1);
    const batch = root.children.find((c) => c instanceof InstancedMesh);
    if (!(batch instanceof InstancedMesh)) throw new Error("no batch");
    const m = new (batch.instanceMatrix.array.constructor as Float32ArrayConstructor)(16);
    m.set(batch.instanceMatrix.array.subarray(32, 48));
    // Third mesh: local z=2 under a parent rotated 90° about y at x=5 → world (7, 0, 0).
    expect(m[12]).toBeCloseTo(7);
    expect(m[14]).toBeCloseTo(0);
  });
});

describe("camera framing", () => {
  it("fits the whole office and zooms in on a room", () => {
    const overview = frameBounds(OFFICE_BOUNDS, 16 / 9);
    const room = frameBounds(roomById("qa").bounds, 16 / 9);
    expect(room.halfHeight).toBeLessThan(overview.halfHeight);
    expect(overview.halfHeight).toBeLessThanOrEqual(MAX_HALF_HEIGHT);
    expect(room.halfHeight).toBeGreaterThanOrEqual(MIN_HALF_HEIGHT);

    // Every corner of the office projects inside the frame.
    const { right, up } = cameraBasis();
    const aspect = 16 / 9;
    for (const x of [OFFICE_BOUNDS.minX, OFFICE_BOUNDS.maxX])
      for (const z of [OFFICE_BOUNDS.minZ, OFFICE_BOUNDS.maxZ]) {
        const p = new Vector3(x, 0, z).sub(overview.target);
        expect(Math.abs(p.dot(up))).toBeLessThanOrEqual(overview.halfHeight + 1e-6);
        expect(Math.abs(p.dot(right))).toBeLessThanOrEqual(overview.halfHeight * aspect + 1e-6);
      }
  });

  it("eases between framings and lands exactly on the target", () => {
    const a = frameBounds(OFFICE_BOUNDS, 1.5);
    const b = frameBounds(roomById("design").bounds, 1.5);
    expect(blendFraming(a, b, 0).halfHeight).toBeCloseTo(a.halfHeight);
    expect(blendFraming(a, b, 1).target.distanceTo(b.target)).toBeCloseTo(0);
    const mid = blendFraming(a, b, 0.5).halfHeight;
    expect(mid).toBeLessThan(a.halfHeight);
    expect(mid).toBeGreaterThan(b.halfHeight);
  });
});

describe("frame statistics", () => {
  it("reports average fps and the 95th percentile frame time", () => {
    const stats = new FrameStats(100);
    expect(stats.snapshot()).toEqual({ fps: 0, frameMsP95: 0, samples: 0 });
    for (let i = 0; i < 95; i++) stats.push(16);
    for (let i = 0; i < 5; i++) stats.push(50);
    stats.push(Number.NaN);
    const s = stats.snapshot();
    expect(s.samples).toBe(100);
    expect(s.frameMsP95).toBe(50);
    expect(s.fps).toBeCloseTo(1000 / 17.7, 0);
  });
});
