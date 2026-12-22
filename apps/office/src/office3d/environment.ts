import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  IcosahedronGeometry,
  Mesh,
  MeshStandardMaterial,
  type BufferGeometry,
  type Object3D,
} from "three";

import {
  MEETING_TABLE,
  OFFICE_BOUNDS,
  OUTER_WALL_HEIGHT,
  ROOMS,
  WALL_HEIGHT,
  WORKSTATIONS,
  roomNode,
  workstationNode,
  type RoomId,
  type Workstation,
} from "./layout.js";

/**
 * Builds the office environment (floors, walls, furniture) from the floor plan. The result is
 * exported to `office.glb`. Every box shares one unit geometry and a handful of materials, so
 * repeated furniture can be drawn instanced at runtime (`instancing.ts`).
 *
 * Node conventions the runtime relies on (keep them in a hand-made replacement):
 * - `Room_<id>` groups with `userData.atlas = "room"`;
 * - `Workstation_<id>` anchors with `userData.atlas = "workstation"`: an avatar sits at the
 *   anchor's origin facing its local +z;
 * - meshes with `userData.floor = true` receive shadows but do not cast them.
 */
export function buildOfficeEnvironment(): Group {
  const unit = new BoxGeometry(1, 1, 1);
  const pot = new CylinderGeometry(0.18, 0.14, 0.32, 14);
  const foliage = new IcosahedronGeometry(0.32, 1);
  const materials = new Map<string, MeshStandardMaterial>();
  const mat = (name: string, color: number, emissive = 0) => {
    let m = materials.get(name);
    if (!m) {
      m = new MeshStandardMaterial({ name, color, roughness: 0.85, metalness: 0 });
      if (emissive) {
        m.emissive.setHex(emissive);
        m.emissiveIntensity = 0.5;
      }
      materials.set(name, m);
    }
    return m;
  };
  const wall = mat("Wall", 0xf3efe7);
  const outer = mat("OuterWall", 0xe6e0d4);
  const wood = mat("Desk", 0xb08968);
  const metal = mat("Metal", 0x5c6470);
  const screen = mat("Screen", 0x1d2838, 0x22344d);
  const chair = mat("Chair", 0x2f3640);
  const plant = mat("Plant", 0x5a8f4e);
  const clay = mat("Pot", 0xc49a6c);
  const rack = mat("Rack", 0x2b2f36);
  const led = mat("Led", 0x46d17a, 0x46d17a);
  const board = mat("Board", 0xfbfbf8);

  const part = (
    name: string,
    material: MeshStandardMaterial,
    size: [number, number, number],
    at: [number, number, number],
    geometry: BufferGeometry = unit,
  ) => {
    const mesh = new Mesh(geometry, material);
    mesh.name = name;
    if (geometry === unit) mesh.scale.set(...size);
    mesh.position.set(...at);
    return mesh;
  };

  const office = new Group();
  office.name = "Office";
  office.userData = { atlas: "office", version: 1 };

  // Base slab and outer walls: tall at the back (north, west), a low kerb at the front so the
  // isometric camera (looking from the south-east) sees into every room.
  const { minX, maxX, minZ, maxZ } = OFFICE_BOUNDS;
  const w = maxX - minX;
  const d = maxZ - minZ;
  const base = part("Base", mat("Base", 0xb6bcc6), [w + 0.6, 0.12, d + 0.6], [0, -0.07, 0]);
  base.userData = { floor: true };
  office.add(base);
  office.add(
    part(
      "WallNorth",
      outer,
      [w + 0.3, OUTER_WALL_HEIGHT, 0.15],
      [0, OUTER_WALL_HEIGHT / 2, minZ - 0.08],
    ),
    part(
      "WallWest",
      outer,
      [0.15, OUTER_WALL_HEIGHT, d + 0.3],
      [minX - 0.08, OUTER_WALL_HEIGHT / 2, 0],
    ),
    part("KerbSouth", outer, [w + 0.3, 0.25, 0.15], [0, 0.125, maxZ + 0.08]),
    part("KerbEast", outer, [0.15, 0.25, d + 0.3], [maxX + 0.08, 0.125, 0]),
  );

  // Low partitions between rooms, each with a central doorway.
  const DOOR = 1.6;
  const partition = (name: string, x: number, z: number, along: "x" | "z", length: number) => {
    const piece = (length - DOOR) / 2;
    for (const [i, offset] of [-1, 1].entries()) {
      const c = offset * (DOOR / 2 + piece / 2);
      office.add(
        along === "x"
          ? part(
              `${name}_${String(i)}`,
              wall,
              [piece, WALL_HEIGHT, 0.1],
              [x + c, WALL_HEIGHT / 2, z],
            )
          : part(
              `${name}_${String(i)}`,
              wall,
              [0.1, WALL_HEIGHT, piece],
              [x, WALL_HEIGHT / 2, z + c],
            ),
      );
    }
  };
  for (const x of [-4, 4]) {
    partition(`PartitionX${String(x)}N`, x, -4, "z", 8);
    partition(`PartitionX${String(x)}S`, x, 4, "z", 8);
  }
  for (const x of [-8, 0, 8]) partition(`PartitionZ${String(x)}`, x, 0, "x", 8);

  const rooms = new Map<RoomId, Group>();
  for (const room of ROOMS) {
    const group = new Group();
    group.name = roomNode(room.id);
    group.userData = { atlas: "room", id: room.id };
    const { bounds: b } = room;
    const floor = part(
      `Floor_${room.id}`,
      mat(`Floor_${room.id}`, room.floor),
      [b.maxX - b.minX - 0.1, 0.02, b.maxZ - b.minZ - 0.1],
      [(b.minX + b.maxX) / 2, 0.0, (b.minZ + b.maxZ) / 2],
    );
    floor.userData = { floor: true };
    group.add(floor);
    rooms.set(room.id, group);
    office.add(group);
  }
  const inRoom = (id: RoomId, ...objects: Object3D[]) => rooms.get(id)?.add(...objects);

  const workstation = (ws: Workstation) => {
    const anchor = new Group();
    anchor.name = workstationNode(ws.id);
    anchor.userData = { atlas: "workstation", id: ws.id, room: ws.room };
    anchor.position.set(ws.x, 0, ws.z);
    anchor.rotation.y = ws.facing;
    anchor.add(
      part("DeskTop", wood, [1.6, 0.05, 0.75], [0, 0.74, 0.78]),
      part("DeskLegFL", metal, [0.05, 0.72, 0.05], [-0.74, 0.36, 0.45]),
      part("DeskLegFR", metal, [0.05, 0.72, 0.05], [0.74, 0.36, 0.45]),
      part("DeskLegBL", metal, [0.05, 0.72, 0.05], [-0.74, 0.36, 1.11]),
      part("DeskLegBR", metal, [0.05, 0.72, 0.05], [0.74, 0.36, 1.11]),
      part("MonitorStand", metal, [0.06, 0.2, 0.06], [0, 0.86, 1.0]),
      part("Monitor", screen, [0.62, 0.38, 0.04], [0, 1.12, 1.0]),
      part("Keyboard", chair, [0.45, 0.02, 0.15], [0, 0.775, 0.62]),
      part("ChairSeat", chair, [0.5, 0.08, 0.5], [0, 0.42, 0]),
      part("ChairBack", chair, [0.5, 0.55, 0.06], [0, 0.72, -0.26]),
      part("ChairPost", metal, [0.06, 0.38, 0.06], [0, 0.19, 0]),
    );
    return anchor;
  };
  for (const ws of WORKSTATIONS) inRoom(ws.room, workstation(ws));

  // Meeting room: a table with chairs.
  const { x: tx, z: tz } = MEETING_TABLE;
  inRoom(
    "meeting",
    part("MeetingTable", wood, [3, 0.06, 1.4], [tx, 0.74, tz]),
    part("MeetingTableBase", metal, [0.2, 0.72, 0.8], [tx, 0.36, tz]),
    ...[-1, 0, 1].flatMap((i) => [
      part(`MeetingChairN${String(i)}`, chair, [0.45, 0.08, 0.45], [tx + i, 0.42, tz - 1.05]),
      part(`MeetingChairS${String(i)}`, chair, [0.45, 0.08, 0.45], [tx + i, 0.42, tz + 1.05]),
    ]),
    part("MeetingScreen", screen, [2.2, 1.2, 0.06], [tx, 1.5, 0.15]),
  );

  // Room character: boards, test devices, server racks, plants.
  inRoom("executive", part("ApprovalBoard", board, [2.4, 1.2, 0.05], [-8, 1.5, -7.9]));
  inRoom("design", part("MoodBoard", board, [2.4, 1.2, 0.05], [0, 1.5, -7.9]));
  inRoom("engineering", part("Whiteboard", board, [2.4, 1.2, 0.05], [8, 1.5, -7.9]));
  inRoom(
    "qa",
    part("DeviceBench", wood, [2.2, 0.05, 0.6], [0, 0.9, 1.0]),
    part("DeviceBenchBase", metal, [2.1, 0.86, 0.5], [0, 0.43, 1.0]),
    ...[-0.7, 0, 0.7].map((x, i) =>
      part(`TestDevice${String(i)}`, screen, [0.22, 0.38, 0.03], [x, 1.12, 1.05]),
    ),
  );
  inRoom(
    "devops",
    ...[6.2, 7.2, 8.2, 9.2].flatMap((x, i) => [
      part(`ServerRack${String(i)}`, rack, [0.7, 1.9, 0.8], [x, 0.95, 1.0]),
      part(`ServerLed${String(i)}`, led, [0.5, 0.04, 0.02], [x, 1.6, 1.41]),
    ]),
  );
  const plants: [RoomId, number, number][] = [
    ["executive", -11.3, -7.3],
    ["executive", -4.7, -7.3],
    ["design", 3.3, -7.3],
    ["engineering", 11.3, -7.3],
    ["meeting", -11.3, 7.3],
    ["qa", 3.3, 7.3],
    ["devops", 11.3, 7.3],
  ];
  for (const [i, [roomId, x, z]] of plants.entries()) {
    inRoom(
      roomId,
      part(`PlantPot${String(i)}`, clay, [1, 1, 1], [x, 0.16, z], pot),
      part(`PlantLeaves${String(i)}`, plant, [1, 1, 1], [x, 0.62, z], foliage),
    );
  }
  return office;
}
