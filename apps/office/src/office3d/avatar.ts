import {
  AnimationClip,
  Bone,
  BoxGeometry,
  Euler,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  SphereGeometry,
  Uint16BufferAttribute,
  VectorKeyframeTrack,
  type BufferGeometry,
  type KeyframeTrack,
  type Object3D,
} from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

import { isMesh } from "./instancing.js";
import { ANIMATION_CLIPS, type AnimationClipName } from "./presence.js";

/**
 * The reusable avatar: one skinned mesh on a bone rig, and one clip per animation state
 * (ARCHITECTURE.md §10.3). It is built here and exported to `avatar.glb`; every agent is a
 * skeleton-aware clone of that asset with its own shirt and status-orb materials. A skinned
 * mesh draws the whole body in two calls (body + shirt), however many parts it has.
 *
 * The avatar sits on a chair at its workstation anchor, facing local +z (towards the desk).
 */

/** Animated joints. Hand-made replacements must keep these node names and the clip names. */
export const RIG_JOINTS = [
  "Hips",
  "Torso",
  "Head",
  "ArmL",
  "ForearmL",
  "ArmR",
  "ForearmR",
] as const;
type Joint = (typeof RIG_JOINTS)[number];

/** Material names the runtime relies on: the shirt and orb are tinted per agent. */
export const AVATAR_MATERIALS = {
  body: "Body",
  shirt: "Shirt",
  orb: "StatusOrb",
} as const;

/** Height above the anchor for status labels and the status orb. */
export const AVATAR_HEAD_HEIGHT = 1.55;
export const AVATAR_BODY_HEIGHT = 0.85;

type Rotation = readonly [number, number, number];

/** Seated base pose: hands resting towards the keyboard. */
const BASE: Readonly<Record<Exclude<Joint, "Hips">, Rotation>> = {
  Torso: [0, 0, 0],
  Head: [0, 0, 0],
  ArmL: [-0.55, 0, -0.08],
  ForearmL: [-0.95, 0, 0],
  ArmR: [-0.55, 0, 0.08],
  ForearmR: [-0.95, 0, 0],
};
const HIPS_Y = 0.5;

export function buildAvatarRig(): Group {
  const unit = new BoxGeometry(1, 1, 1);
  const head = new SphereGeometry(0.15, 16, 12);
  const cap = new SphereGeometry(0.158, 16, 6, 0, Math.PI * 2, 0, Math.PI / 2);
  const orb = new SphereGeometry(0.07, 12, 8);
  // Part colours; they become vertex colours of the body (the shirt keeps its own material).
  const material = (name: string, color: number) =>
    new MeshStandardMaterial({ name, color, roughness: 0.85, metalness: 0 });
  const skin = material("Skin", 0xe0b18f);
  const hair = material("Hair", 0x3b2a20);
  const shirt = material(AVATAR_MATERIALS.shirt, 0x2a9d8f);
  const pants = material("Pants", 0x3a3f4b);
  const orbMaterial = new MeshStandardMaterial({
    name: AVATAR_MATERIALS.orb,
    color: 0x8a94a6,
    emissive: 0x8a94a6,
    emissiveIntensity: 0.6,
    roughness: 0.4,
  });

  const box = (
    name: string,
    mat: MeshStandardMaterial,
    size: [number, number, number],
    at: [number, number, number],
  ) => {
    const mesh = new Mesh(unit, mat);
    mesh.name = name;
    mesh.scale.set(...size);
    mesh.position.set(...at);
    return mesh;
  };
  const joint = (name: Joint, at: [number, number, number]) => {
    const node = new Bone();
    node.name = name;
    node.position.set(...at);
    if (name !== "Hips") node.rotation.set(...BASE[name]);
    return node;
  };

  const root = new Group();
  root.name = "Avatar";
  root.userData = { atlas: "avatar", version: 1 };

  const hips = joint("Hips", [0, HIPS_Y, 0]);
  hips.add(box("Pelvis", pants, [0.36, 0.16, 0.3], [0, 0, 0]));
  for (const side of [-1, 1] as const) {
    const thigh = box(
      side < 0 ? "ThighL" : "ThighR",
      pants,
      [0.14, 0.14, 0.42],
      [side * 0.1, -0.02, 0.2],
    );
    const shin = box(
      side < 0 ? "ShinL" : "ShinR",
      pants,
      [0.12, 0.46, 0.12],
      [side * 0.1, -0.25, 0.4],
    );
    const shoe = box(
      side < 0 ? "ShoeL" : "ShoeR",
      hair,
      [0.13, 0.06, 0.2],
      [side * 0.1, -0.47, 0.44],
    );
    hips.add(thigh, shin, shoe);
  }

  const torso = joint("Torso", [0, 0.08, 0]);
  torso.add(box("Chest", shirt, [0.4, 0.5, 0.24], [0, 0.25, 0]));
  const neck = joint("Head", [0, 0.52, 0]);
  const headMesh = new Mesh(head, skin);
  headMesh.name = "HeadMesh";
  headMesh.position.set(0, 0.17, 0);
  const hairMesh = new Mesh(cap, hair);
  hairMesh.name = "HairMesh";
  hairMesh.position.set(0, 0.19, -0.01);
  neck.add(headMesh, hairMesh);
  torso.add(neck);

  for (const side of [-1, 1] as const) {
    const shoulder = joint(side < 0 ? "ArmL" : "ArmR", [side * 0.26, 0.46, 0]);
    shoulder.add(
      box(side < 0 ? "UpperArmL" : "UpperArmR", shirt, [0.11, 0.3, 0.11], [0, -0.15, 0]),
    );
    const elbow = joint(side < 0 ? "ForearmL" : "ForearmR", [0, -0.3, 0]);
    elbow.add(box(side < 0 ? "LowerArmL" : "LowerArmR", skin, [0.09, 0.28, 0.09], [0, -0.14, 0]));
    shoulder.add(elbow);
    torso.add(shoulder);
  }
  hips.add(torso);
  root.add(hips);
  skinParts(root, shirt);

  const status = new Mesh(orb, orbMaterial);
  status.name = "StatusOrbMesh";
  status.position.set(0, AVATAR_HEAD_HEIGHT, 0);
  root.add(status);
  return root;
}

/**
 * Replace the rigid part meshes with one skinned mesh: each part is baked into the bind pose and
 * weighted fully to its joint, body parts carry their colour as vertex colours, and the shirt
 * keeps a material of its own (a second geometry group) so it can be tinted per agent.
 */
function skinParts(root: Group, shirt: MeshStandardMaterial): void {
  root.updateMatrixWorld(true);
  const bones = RIG_JOINTS.map((name) => {
    const bone = root.getObjectByName(name);
    if (!(bone instanceof Bone)) throw new Error(`Missing joint ${name}`);
    return bone;
  });
  const parts: Mesh[] = [];
  root.traverse((o) => {
    if (isMesh(o)) parts.push(o);
  });
  const body: BufferGeometry[] = [];
  const shirtParts: BufferGeometry[] = [];
  for (const part of parts) {
    let owner: Object3D | null = part.parent;
    while (owner && !(owner instanceof Bone)) owner = owner.parent;
    const boneIndex = bones.indexOf(owner as Bone);
    const geometry = part.geometry.clone().applyMatrix4(part.matrixWorld);
    const count = geometry.getAttribute("position").count;
    const color = (part.material as MeshStandardMaterial).color;
    const isShirt = part.material === shirt;
    const rgb = isShirt ? [1, 1, 1] : [color.r, color.g, color.b];
    geometry.setAttribute(
      "skinIndex",
      new Uint16BufferAttribute(
        Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : boneIndex)),
        4,
      ),
    );
    geometry.setAttribute(
      "skinWeight",
      new Float32BufferAttribute(
        Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : 1)),
        4,
      ),
    );
    geometry.setAttribute(
      "color",
      new Float32BufferAttribute(
        Array.from({ length: count * 3 }, (_, i) => rgb[i % 3] ?? 1),
        3,
      ),
    );
    (isShirt ? shirtParts : body).push(geometry);
    part.removeFromParent();
  }
  // Every part has the same attributes, so merging cannot fail (the asset tests load the result).
  const geometry = mergeGeometries([mergeGeometries(body), mergeGeometries(shirtParts)], true);
  const bodyMaterial = new MeshStandardMaterial({
    name: AVATAR_MATERIALS.body,
    vertexColors: true,
    roughness: 0.85,
    metalness: 0,
  });
  const mesh = new SkinnedMesh(geometry, [bodyMaterial, shirt]);
  mesh.name = "Body";
  root.add(mesh);
  mesh.bind(new Skeleton(bones));
}

// ------------------------------------------------------------------------------- animations

type Pose = Partial<Record<Exclude<Joint, "Hips">, Rotation>> & { lift?: number };
interface ClipSpec {
  duration: number;
  /** Keyframes at fractions of the duration; the last should equal the first for loops. */
  keys: readonly (readonly [number, Pose])[];
}

const add = (a: Rotation, b: Rotation): Rotation => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/** Poses are offsets from the seated base pose. */
const CLIPS: Readonly<Record<AnimationClipName, ClipSpec>> = {
  idle: {
    duration: 3.2,
    keys: [
      [0, {}],
      [0.5, { Torso: [0.03, 0, 0], Head: [0.04, 0.12, 0] }],
      [1, {}],
    ],
  },
  thinking: {
    duration: 3,
    keys: [
      [
        0,
        {
          Torso: [-0.06, 0, 0],
          Head: [-0.12, 0, 0.12],
          ArmR: [-0.75, 0, 0.3],
          ForearmR: [-1, 0, 0],
        },
      ],
      [
        0.5,
        {
          Torso: [-0.06, 0, 0],
          Head: [-0.18, 0.15, 0.08],
          ArmR: [-0.75, 0, 0.3],
          ForearmR: [-0.95, 0, 0],
        },
      ],
      [
        1,
        {
          Torso: [-0.06, 0, 0],
          Head: [-0.12, 0, 0.12],
          ArmR: [-0.75, 0, 0.3],
          ForearmR: [-1, 0, 0],
        },
      ],
    ],
  },
  typing: {
    duration: 0.6,
    keys: [
      [0, { Head: [0.12, 0, 0], ForearmL: [-0.08, 0, 0], ForearmR: [0.06, 0, 0] }],
      [0.5, { Head: [0.12, 0, 0], ForearmL: [0.06, 0, 0], ForearmR: [-0.08, 0, 0] }],
      [1, { Head: [0.12, 0, 0], ForearmL: [-0.08, 0, 0], ForearmR: [0.06, 0, 0] }],
    ],
  },
  inspecting: {
    duration: 2.4,
    keys: [
      [0, { Torso: [0.18, 0, 0], Head: [0.05, -0.22, 0] }],
      [0.5, { Torso: [0.18, 0, 0], Head: [0.05, 0.22, 0] }],
      [1, { Torso: [0.18, 0, 0], Head: [0.05, -0.22, 0] }],
    ],
  },
  reading: {
    duration: 3,
    keys: [
      [
        0,
        {
          Torso: [0.06, 0, 0],
          Head: [0.32, 0, -0.05],
          ArmL: [-0.3, 0, 0.1],
          ForearmL: [-0.45, 0, 0],
          ArmR: [-0.3, 0, -0.1],
          ForearmR: [-0.45, 0, 0],
        },
      ],
      [
        0.5,
        {
          Torso: [0.06, 0, 0],
          Head: [0.32, 0, 0.05],
          ArmL: [-0.3, 0, 0.1],
          ForearmL: [-0.45, 0, 0],
          ArmR: [-0.3, 0, -0.1],
          ForearmR: [-0.45, 0, 0],
        },
      ],
      [
        1,
        {
          Torso: [0.06, 0, 0],
          Head: [0.32, 0, -0.05],
          ArmL: [-0.3, 0, 0.1],
          ForearmL: [-0.45, 0, 0],
          ArmR: [-0.3, 0, -0.1],
          ForearmR: [-0.45, 0, 0],
        },
      ],
    ],
  },
  waiting: {
    duration: 4,
    keys: [
      [0, { Torso: [-0.1, 0, 0], Head: [-0.05, -0.35, 0], ForearmR: [0.05, 0, 0] }],
      [0.25, { Torso: [-0.1, 0, 0], Head: [-0.05, 0, 0], ForearmR: [-0.1, 0, 0] }],
      [0.5, { Torso: [-0.1, 0, 0], Head: [-0.05, 0.35, 0], ForearmR: [0.05, 0, 0] }],
      [0.75, { Torso: [-0.1, 0, 0], Head: [-0.05, 0, 0], ForearmR: [-0.1, 0, 0] }],
      [1, { Torso: [-0.1, 0, 0], Head: [-0.05, -0.35, 0], ForearmR: [0.05, 0, 0] }],
    ],
  },
  concerned: {
    duration: 1.6,
    keys: [
      [
        0,
        {
          Torso: [0.1, 0, 0],
          Head: [0.15, -0.25, 0],
          ArmR: [-1.9, 0, 0.35],
          ForearmR: [-0.9, 0, 0],
        },
      ],
      [
        0.5,
        {
          Torso: [0.1, 0, 0],
          Head: [0.15, 0.25, 0],
          ArmR: [-1.9, 0, 0.35],
          ForearmR: [-0.9, 0, 0],
        },
      ],
      [
        1,
        {
          Torso: [0.1, 0, 0],
          Head: [0.15, -0.25, 0],
          ArmR: [-1.9, 0, 0.35],
          ForearmR: [-0.9, 0, 0],
        },
      ],
    ],
  },
  celebrate: {
    duration: 1.2,
    keys: [
      [
        0,
        {
          Torso: [-0.1, 0, 0],
          ArmL: [-2.3, 0, -0.35],
          ForearmL: [0.7, 0, 0],
          ArmR: [-2.3, 0, 0.35],
          ForearmR: [0.7, 0, 0],
          lift: 0,
        },
      ],
      [
        0.5,
        {
          Torso: [-0.15, 0, 0],
          Head: [-0.15, 0, 0],
          ArmL: [-2.3, 0, -0.6],
          ForearmL: [0.7, 0, 0],
          ArmR: [-2.3, 0, 0.6],
          ForearmR: [0.7, 0, 0],
          lift: 0.06,
        },
      ],
      [
        1,
        {
          Torso: [-0.1, 0, 0],
          ArmL: [-2.3, 0, -0.35],
          ForearmL: [0.7, 0, 0],
          ArmR: [-2.3, 0, 0.35],
          ForearmR: [0.7, 0, 0],
          lift: 0,
        },
      ],
    ],
  },
  alert: {
    duration: 1,
    keys: [
      [
        0,
        {
          Torso: [-0.14, 0, 0],
          Head: [-0.18, 0, 0],
          ArmL: [-0.8, 0, -0.5],
          ForearmL: [-0.7, 0, 0],
          ArmR: [-0.8, 0, 0.5],
          ForearmR: [-0.7, 0, 0],
        },
      ],
      [
        0.5,
        {
          Torso: [-0.14, 0, 0.03],
          Head: [-0.18, 0.08, 0],
          ArmL: [-0.8, 0, -0.55],
          ForearmL: [-0.7, 0, 0],
          ArmR: [-0.8, 0, 0.55],
          ForearmR: [-0.7, 0, 0],
        },
      ],
      [
        1,
        {
          Torso: [-0.14, 0, 0],
          Head: [-0.18, 0, 0],
          ArmL: [-0.8, 0, -0.5],
          ForearmL: [-0.7, 0, 0],
          ArmR: [-0.8, 0, 0.5],
          ForearmR: [-0.7, 0, 0],
        },
      ],
    ],
  },
  inactive: {
    duration: 2,
    keys: [
      [
        0,
        {
          Torso: [0.35, 0, 0],
          Head: [0.45, 0, 0.1],
          ArmL: [0.45, 0, 0.02],
          ForearmL: [0.6, 0, 0],
          ArmR: [0.45, 0, -0.02],
          ForearmR: [0.6, 0, 0],
        },
      ],
      [
        1,
        {
          Torso: [0.35, 0, 0],
          Head: [0.45, 0, 0.1],
          ArmL: [0.45, 0, 0.02],
          ForearmL: [0.6, 0, 0],
          ArmR: [0.45, 0, -0.02],
          ForearmR: [0.6, 0, 0],
        },
      ],
    ],
  },
};

/**
 * One clip per animation state. Every clip animates every joint (unused joints hold the base
 * pose), so cross-fading between any two clips never leaves a joint in a stale pose.
 */
export function buildAvatarClips(): AnimationClip[] {
  const euler = new Euler();
  const q = new Quaternion();
  return ANIMATION_CLIPS.map((name) => {
    const spec = CLIPS[name];
    const times = spec.keys.map(([f]) => Number((f * spec.duration).toFixed(4)));
    const tracks: KeyframeTrack[] = [];
    for (const joint of Object.keys(BASE) as (keyof typeof BASE)[]) {
      const values: number[] = [];
      for (const [, pose] of spec.keys) {
        euler.set(...add(BASE[joint], pose[joint] ?? [0, 0, 0]));
        q.setFromEuler(euler);
        values.push(q.x, q.y, q.z, q.w);
      }
      tracks.push(new QuaternionKeyframeTrack(`${joint}.quaternion`, times, values));
    }
    tracks.push(
      new VectorKeyframeTrack(
        "Hips.position",
        times,
        spec.keys.flatMap(([, pose]) => [0, HIPS_Y + (pose.lift ?? 0), 0]),
      ),
    );
    return new AnimationClip(name, spec.duration, tracks);
  });
}
