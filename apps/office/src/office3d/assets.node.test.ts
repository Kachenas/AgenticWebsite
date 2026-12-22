import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Object3D } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { describe, expect, it } from "vitest";

import { RIG_JOINTS } from "./avatar.js";
import { buildAvatarGlb, buildOfficeGlb } from "./build-assets.js";
import { ROOMS, WORKSTATIONS, roomNode, workstationNode } from "./layout.js";
import { ANIMATION_CLIPS } from "./presence.js";

// Paths, not URLs: the test DOM replaces the global URL class.
const OFFICE = path.join(import.meta.dirname, "assets/office.glb");
const AVATAR = path.join(import.meta.dirname, "assets/avatar.glb");
const UPDATE = process.env["ATLAS_UPDATE_ASSETS"] === "1";

const parse = (bytes: Uint8Array) =>
  new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    "",
  );
const names = (root: Object3D) => {
  const out = new Set<string>();
  root.traverse((o) => out.add(o.name));
  return out;
};

describe("office assets", () => {
  it("committed GLBs match the generator (ATLAS_UPDATE_ASSETS=1 rewrites them)", async () => {
    const [office, avatar] = await Promise.all([buildOfficeGlb(), buildAvatarGlb()]);
    if (UPDATE) {
      await writeFile(OFFICE, office);
      await writeFile(AVATAR, avatar);
    }
    expect(Buffer.from(await readFile(OFFICE)).equals(Buffer.from(office))).toBe(true);
    expect(Buffer.from(await readFile(AVATAR)).equals(Buffer.from(avatar))).toBe(true);
  });

  it("office GLB has every room and workstation anchor, with metadata", async () => {
    const gltf = await parse(await readFile(OFFICE));
    const found = names(gltf.scene);
    for (const room of ROOMS) expect(found).toContain(roomNode(room.id));
    for (const ws of WORKSTATIONS) {
      const anchor = gltf.scene.getObjectByName(workstationNode(ws.id));
      expect(anchor?.userData).toMatchObject({ atlas: "workstation", id: ws.id, room: ws.room });
      expect(anchor?.position.x).toBeCloseTo(ws.x);
      expect(anchor?.position.z).toBeCloseTo(ws.z);
    }
  });

  it("avatar GLB has the rig joints and one clip per animation state", async () => {
    const gltf = await parse(await readFile(AVATAR));
    const found = names(gltf.scene);
    for (const joint of RIG_JOINTS) expect(found).toContain(joint);
    expect(gltf.animations.map((c) => c.name).sort()).toEqual([...ANIMATION_CLIPS].sort());
    for (const clip of gltf.animations) expect(clip.validate()).toBe(true);
  });

  it("stays small enough to load instantly on a local machine", async () => {
    const [office, avatar] = await Promise.all([readFile(OFFICE), readFile(AVATAR)]);
    expect(office.byteLength).toBeLessThan(200_000);
    expect(avatar.byteLength).toBeLessThan(100_000);
  });
});
