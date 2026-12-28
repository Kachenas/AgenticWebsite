import {
  AnimationMixer,
  BoxGeometry,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PCFShadowMap,
  Raycaster,
  RingGeometry,
  Scene,
  Timer,
  Vector2,
  Vector3,
  WebGLRenderer,
  type AnimationAction,
  type AnimationClip,
  type Material,
  type Object3D,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";

import type { Tone } from "../format.js";
import avatarUrl from "./assets/avatar.glb?url";
import officeUrl from "./assets/office.glb?url";
import { AVATAR_BODY_HEIGHT, AVATAR_HEAD_HEIGHT, AVATAR_MATERIALS, RIG_JOINTS } from "./avatar.js";
import {
  CAMERA_DISTANCE,
  VIEW_DIRECTION,
  blendFraming,
  cameraBasis,
  clampHalfHeight,
  frameBounds,
  type Framing,
} from "./camera.js";
import { instanceRepeatedMeshes, isMesh } from "./instancing.js";
import {
  OFFICE_BOUNDS,
  ROOMS,
  roomById,
  roomNode,
  workstationNode,
  type RoomId,
} from "./layout.js";
import { FrameStats, type AssetTiming, type OfficePerf } from "./perf.js";
import { ANIMATION_CLIPS, type AnimationClipName } from "./presence.js";
import type { SceneAgent, SceneRoom } from "./view-model.js";

/**
 * The Three.js office (ARCHITECTURE.md §10). It only draws what it is given: `setAgents` with
 * presences derived from backend state. Nothing in here decides or reports agent state.
 *
 * Loaded with a dynamic import, so three.js and the GLB assets never delay the dashboard.
 */

export interface OfficeSceneOptions {
  canvas: HTMLCanvasElement;
  /** Element over the canvas that receives the HTML labels (text only, never HTML). */
  overlay: HTMLElement;
  reducedMotion: boolean;
  dark: boolean;
  onSelect: (agentKey: string | null) => void;
  onFocusRoom: (room: RoomId) => void;
  /** Failures after loading (for example a lost WebGL context). */
  onFailure: (message: string) => void;
}

export const OFFICE_ASSETS = { office: officeUrl, avatar: avatarUrl };

const TONE_COLORS: Record<Tone, number> = {
  good: 0x1f8a4c,
  bad: 0xc53030,
  warn: 0xd69e2e,
  busy: 0x2f5bd3,
  neutral: 0x8a94a6,
};
const INACTIVE_SHIRT = 0x9aa1ac;
const FADE_SECONDS = 0.35;
const CAMERA_TWEEN_MS = 550;
/** Reduced motion: hold each clip's pose at this fraction of its duration. */
const STILL_POSE_AT = 0.25;

interface AvatarInstance {
  key: string;
  root: Object3D;
  mixer: AnimationMixer;
  actions: Map<AnimationClipName, AnimationAction>;
  current: AnimationClipName | null;
  shirt: MeshStandardMaterial;
  orb: MeshStandardMaterial;
  orbMesh: Object3D;
  hit: Mesh;
  label: HTMLButtonElement;
  labelText: { name: HTMLElement; state: HTMLElement; detail: HTMLElement; dot: HTMLElement };
  lastLabel: string;
  lastHit: string;
  agent: SceneAgent;
  pulse: boolean;
}

interface RoomLabel {
  id: RoomId;
  element: HTMLButtonElement;
  indicator: HTMLElement;
  anchor: Vector3;
  last: string;
}

async function loadGlb(name: string, url: string): Promise<{ gltf: GLTF; timing: AssetTiming }> {
  const started = performance.now();
  let response: Response;
  try {
    response = await fetch(url, { credentials: "same-origin" });
  } catch {
    throw new Error(`Could not download the ${name} model.`);
  }
  if (!response.ok)
    throw new Error(`Could not download the ${name} model (HTTP ${String(response.status)}).`);
  const bytes = await response.arrayBuffer();
  const fetched = performance.now();
  let gltf: GLTF;
  try {
    gltf = await new GLTFLoader().parseAsync(bytes, "");
  } catch {
    throw new Error(`The ${name} model is not a valid glTF file.`);
  }
  const timing = {
    name,
    bytes: bytes.byteLength,
    fetchMs: Math.round(fetched - started),
    parseMs: Math.round(performance.now() - fetched),
  };
  return { gltf, timing };
}
type GLTF = Awaited<ReturnType<GLTFLoader["parseAsync"]>>;

/** Check a loaded office/avatar pair has what the runtime relies on (named nodes, clips). */
function validateAssets(office: Object3D, avatar: Object3D, clips: AnimationClip[]): void {
  for (const room of ROOMS) {
    if (!office.getObjectByName(roomNode(room.id)))
      throw new Error(`The office model has no ${room.name}.`);
  }
  for (const joint of RIG_JOINTS) {
    if (!avatar.getObjectByName(joint)) throw new Error(`The avatar model has no ${joint} joint.`);
  }
  const materials = new Set<string>();
  avatar.traverse((o) => {
    if (!isMesh(o)) return;
    const m = o.material;
    for (const each of Array.isArray(m) ? m : [m]) materials.add(each.name);
  });
  for (const name of [AVATAR_MATERIALS.shirt, AVATAR_MATERIALS.orb]) {
    if (!materials.has(name)) throw new Error(`The avatar model has no "${name}" material.`);
  }
  const names = new Set(clips.map((c) => c.name));
  for (const clip of ANIMATION_CLIPS) {
    if (!names.has(clip)) throw new Error(`The avatar model has no "${clip}" animation.`);
  }
}

export class OfficeScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
  private readonly timer = new Timer();
  private readonly stats = new FrameStats();
  private readonly raycaster = new Raycaster();
  private readonly avatars = new Map<string, AvatarInstance>();
  private readonly rooms: RoomLabel[] = [];
  private readonly selectionRing: Mesh;
  private readonly hoverRing: Mesh;
  private readonly hitGeometry = new BoxGeometry(0.9, 1.7, 1);
  private readonly hitMaterial = new MeshBasicMaterial({ visible: false });
  private readonly resizeObserver: ResizeObserver;
  private framing: Framing = { target: new Vector3(), halfHeight: 10 };
  private tween: { from: Framing; to: Framing; start: number } | null = null;
  private focused: RoomId | null = null;
  private selected: string | null = null;
  private hovered: string | null = null;
  private raf = 0;
  private disposed = false;
  private readyMs = 0;
  private instancedGroups = 0;
  private drag: { x: number; y: number; moved: boolean } | null = null;
  private readonly listeners: (() => void)[] = [];

  private constructor(
    private readonly options: OfficeSceneOptions,
    office: Object3D,
    private readonly avatarTemplate: Object3D,
    private readonly clips: Map<AnimationClipName, AnimationClip>,
    private readonly assetTimings: AssetTiming[],
  ) {
    const { canvas } = options;
    // Transparent canvas: the stage's CSS backdrop (blueprint grid and glow) shows behind the
    // office, so the 3D view matches the rest of the dashboard in light and dark mode.
    this.renderer = new WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: "default",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.scene.background = null;

    const sky = new HemisphereLight(0xffffff, options.dark ? 0x30343c : 0xb8bcc4, 2.2);
    const sun = new DirectionalLight(0xffffff, 2.4);
    sun.position.set(10, 22, 8);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0004;
    Object.assign(sun.shadow.camera, { left: -16, right: 16, top: 14, bottom: -14, far: 60 });
    this.scene.add(sky, sun);

    office.traverse((o) => {
      if (o instanceof Mesh) {
        o.receiveShadow = true;
        o.castShadow = o.userData["floor"] !== true;
      }
    });
    this.instancedGroups = instanceRepeatedMeshes(office);
    this.scene.add(office);

    const ring = (color: number, opacity: number) => {
      const mesh = new Mesh(
        new RingGeometry(0.55, 0.68, 40),
        new MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false }),
      );
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      this.scene.add(mesh);
      return mesh;
    };
    this.selectionRing = ring(0x2f5bd3, 0.95);
    this.hoverRing = ring(0x2f5bd3, 0.4);

    this.buildRoomLabels();
    this.bindInput();
    this.resizeObserver = new ResizeObserver(() => {
      this.resize();
    });
    const parent = canvas.parentElement;
    if (parent) this.resizeObserver.observe(parent);
    this.resize();
    this.framing = this.overviewFraming();
    this.applyFraming();
  }

  /** Download and validate the assets, then build the scene. Throws a readable error. */
  static async create(options: OfficeSceneOptions): Promise<OfficeScene> {
    const started = performance.now();
    const [office, avatar] = await Promise.all([
      loadGlb("office", OFFICE_ASSETS.office),
      loadGlb("avatar", OFFICE_ASSETS.avatar),
    ]);
    validateAssets(office.gltf.scene, avatar.gltf.scene, avatar.gltf.animations);
    const clips = new Map(
      avatar.gltf.animations.map((c) => [c.name as AnimationClipName, c] as const),
    );
    const scene = new OfficeScene(options, office.gltf.scene, avatar.gltf.scene, clips, [
      office.timing,
      avatar.timing,
    ]);
    scene.start(started);
    return scene;
  }

  // ------------------------------------------------------------------------------ public API

  /** Show exactly these agents. Agents without a workstation in the model are skipped. */
  setAgents(agents: readonly SceneAgent[]): void {
    const keep = new Set<string>();
    for (const agent of agents) {
      const anchor = this.scene.getObjectByName(workstationNode(agent.workstationId));
      if (!anchor) continue;
      keep.add(agent.key);
      const avatar = this.avatars.get(agent.key) ?? this.addAvatar(agent, anchor);
      this.updateAvatar(avatar, agent);
    }
    for (const [key, avatar] of this.avatars) {
      if (!keep.has(key)) this.removeAvatar(avatar);
    }
    this.syncRings();
    this.invalidate();
  }

  setRooms(rooms: readonly SceneRoom[]): void {
    for (const room of rooms) {
      const label = this.rooms.find((r) => r.id === room.id);
      if (!label) continue;
      const text = room.indicator ?? "";
      label.indicator.textContent = text;
      label.indicator.hidden = text === "";
    }
    this.invalidate();
  }

  setSelected(agentKey: string | null): void {
    this.selected = agentKey;
    for (const avatar of this.avatars.values())
      avatar.label.setAttribute("aria-pressed", String(avatar.key === agentKey));
    this.syncRings();
    this.invalidate();
  }

  /** Move the camera to a room, or back to the whole office. */
  focusRoom(room: RoomId | null): void {
    this.focused = room;
    const to = room ? this.roomFraming(room) : this.overviewFraming();
    if (this.options.reducedMotion) {
      this.framing = to;
      this.applyFraming();
    } else {
      this.tween = { from: this.framing, to, start: performance.now() };
    }
    this.invalidate();
  }

  perf(): OfficePerf {
    const info = this.renderer.info.render;
    return {
      ...this.stats.snapshot(),
      drawCalls: info.calls,
      triangles: info.triangles,
      pixelRatio: this.renderer.getPixelRatio(),
      readyMs: this.readyMs,
      assets: this.assetTimings,
      instancedGroups: this.instancedGroups,
      continuous: !this.options.reducedMotion,
    };
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    for (const off of this.listeners) off();
    for (const avatar of this.avatars.values()) this.removeAvatar(avatar);
    for (const room of this.rooms) room.element.remove();
    const materials = new Set<Material>();
    this.scene.traverse((o) => {
      if (o instanceof Mesh) {
        (o.geometry as { dispose: () => void }).dispose();
        const m = o.material as Material | Material[];
        for (const each of Array.isArray(m) ? m : [m]) materials.add(each);
      }
    });
    for (const m of materials) m.dispose();
    this.hitGeometry.dispose();
    this.renderer.dispose();
  }

  // --------------------------------------------------------------------------- avatars

  private addAvatar(agent: SceneAgent, anchor: Object3D): AvatarInstance {
    // Skeleton-aware clone: each copy gets its own bones, bound to its own skinned mesh.
    const root = cloneSkinned(this.avatarTemplate);
    root.name = `Agent_${agent.key}`;
    anchor.updateWorldMatrix(true, false);
    anchor.getWorldPosition(root.position);
    anchor.getWorldQuaternion(root.quaternion);

    // Each agent gets its own shirt and status-orb materials; the rest stay shared.
    const meshes: Mesh[] = [];
    root.traverse((o) => {
      if (isMesh(o)) meshes.push(o);
    });
    const materialsOf = (mesh: Mesh): Material[] => {
      const m = mesh.material;
      return Array.isArray(m) ? m : [m];
    };
    const find = (name: string) => meshes.flatMap(materialsOf).find((m) => m.name === name);
    const shirtSource = find(AVATAR_MATERIALS.shirt);
    const orbSource = find(AVATAR_MATERIALS.orb);
    if (
      !(shirtSource instanceof MeshStandardMaterial) ||
      !(orbSource instanceof MeshStandardMaterial)
    )
      throw new Error("The avatar model is missing materials.");
    const shirt = shirtSource.clone();
    const orb = orbSource.clone();
    let orbMesh: Mesh | undefined;
    for (const mesh of meshes) {
      // Skinned bounds follow the bind pose, not the animation: never cull avatars.
      mesh.frustumCulled = false;
      const list = materialsOf(mesh);
      const swapped = list.map((m) => (m === shirtSource ? shirt : m === orbSource ? orb : m));
      mesh.material = swapped.length === 1 ? (swapped[0] ?? shirt) : swapped;
      const isOrb = list.includes(orbSource);
      if (isOrb) orbMesh = mesh;
      mesh.castShadow = !isOrb;
    }
    if (!orbMesh) throw new Error("The avatar model has no status orb.");

    const hit = new Mesh(this.hitGeometry, this.hitMaterial);
    hit.position.set(0, AVATAR_BODY_HEIGHT, 0.15);
    hit.userData = { agentKey: agent.key };
    root.add(hit);
    this.scene.add(root);

    const label = document.createElement("button");
    label.type = "button";
    label.className = "office-label";
    label.dataset["agent"] = agent.key;
    const dot = document.createElement("span");
    dot.className = "dot";
    const name = document.createElement("strong");
    const state = document.createElement("span");
    state.className = "state";
    const detail = document.createElement("span");
    detail.className = "detail";
    label.append(dot, name, state, detail);
    label.addEventListener("click", () => {
      this.options.onSelect(agent.key);
    });
    this.options.overlay.append(label);

    const avatar: AvatarInstance = {
      key: agent.key,
      root,
      mixer: new AnimationMixer(root),
      actions: new Map(),
      current: null,
      shirt,
      orb,
      orbMesh,
      hit,
      label,
      labelText: { name, state, detail, dot },
      lastLabel: "",
      lastHit: "",
      agent,
      pulse: false,
    };
    this.avatars.set(agent.key, avatar);
    return avatar;
  }

  private updateAvatar(avatar: AvatarInstance, agent: SceneAgent): void {
    avatar.agent = agent;
    avatar.shirt.color.setHex(agent.inactive ? INACTIVE_SHIRT : agent.color);
    const tone = TONE_COLORS[agent.tone];
    avatar.orb.color.setHex(tone);
    avatar.orb.emissive.setHex(tone);
    avatar.pulse = agent.tone === "bad" || agent.tone === "warn";
    if (!avatar.pulse) avatar.orbMesh.scale.setScalar(1);

    const { label, labelText } = avatar;
    label.dataset["status"] = agent.status;
    label.dataset["clip"] = agent.clip;
    label.dataset["tone"] = agent.tone;
    label.classList.toggle("inactive", agent.inactive);
    label.setAttribute(
      "aria-label",
      `${agent.name}: ${agent.statusLabel}${agent.detail ? `, ${agent.detail}` : ""}`,
    );
    labelText.name.textContent = agent.name;
    labelText.state.textContent = agent.statusLabel;
    labelText.detail.textContent = agent.detail ?? "";
    labelText.detail.hidden = !agent.detail;
    labelText.dot.className = `dot ${agent.tone}`;
    this.play(avatar, agent.clip);
  }

  private play(avatar: AvatarInstance, clipName: AnimationClipName): void {
    if (avatar.current === clipName) return;
    const clip = this.clips.get(clipName);
    if (!clip) return;
    const next = avatar.actions.get(clipName) ?? avatar.mixer.clipAction(clip);
    avatar.actions.set(clipName, next);
    const previous = avatar.current ? avatar.actions.get(avatar.current) : undefined;
    avatar.current = clipName;
    next.reset();
    if (this.options.reducedMotion) {
      previous?.stop();
      next.play();
      next.time = clip.duration * STILL_POSE_AT;
      next.paused = true;
      avatar.mixer.update(0);
      return;
    }
    // Desynchronise identical clips so a room of typists does not move in lockstep.
    next.time = ((hash(avatar.key) % 1000) / 1000) * clip.duration;
    next.play();
    if (previous) next.crossFadeFrom(previous, FADE_SECONDS, false);
  }

  private removeAvatar(avatar: AvatarInstance): void {
    avatar.mixer.stopAllAction();
    avatar.root.removeFromParent();
    avatar.shirt.dispose();
    avatar.orb.dispose();
    avatar.label.remove();
    this.avatars.delete(avatar.key);
  }

  private syncRings(): void {
    const place = (ring: Mesh, key: string | null) => {
      const avatar = key ? this.avatars.get(key) : undefined;
      ring.visible = avatar !== undefined;
      if (avatar) ring.position.set(avatar.root.position.x, 0.03, avatar.root.position.z);
    };
    place(this.selectionRing, this.selected);
    place(this.hoverRing, this.hovered !== this.selected ? this.hovered : null);
  }

  // ---------------------------------------------------------------------------- rooms

  private buildRoomLabels(): void {
    for (const room of ROOMS) {
      const element = document.createElement("button");
      element.type = "button";
      element.className = "office-room-label";
      element.dataset["room"] = room.id;
      const name = document.createElement("strong");
      name.textContent = room.name;
      const indicator = document.createElement("span");
      indicator.className = "indicator";
      indicator.hidden = true;
      element.append(name, indicator);
      element.addEventListener("click", () => {
        this.options.onFocusRoom(room.id);
      });
      this.options.overlay.append(element);
      const { bounds } = room;
      this.rooms.push({
        id: room.id,
        element,
        indicator,
        anchor: new Vector3(bounds.minX + 0.6, 0.05, bounds.maxZ - 0.6),
        last: "",
      });
    }
  }

  private overviewFraming(): Framing {
    return frameBounds(OFFICE_BOUNDS, this.aspect(), 1.04);
  }

  private roomFraming(id: RoomId): Framing {
    return frameBounds(roomById(id).bounds, this.aspect(), 1.12);
  }

  // ---------------------------------------------------------------------------- input

  private bindInput(): void {
    const { canvas } = this.options;
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      handler: (event: HTMLElementEventMap[K]) => void,
      options?: AddEventListenerOptions,
    ) => {
      canvas.addEventListener(type, handler, options);
      this.listeners.push(() => {
        canvas.removeEventListener(type, handler);
      });
    };

    on("pointerdown", (e) => {
      this.drag = { x: e.clientX, y: e.clientY, moved: false };
    });
    on("pointermove", (e) => {
      if (this.drag && (e.buttons & 1) === 1) {
        const dx = e.clientX - this.drag.x;
        const dy = e.clientY - this.drag.y;
        if (this.drag.moved || Math.hypot(dx, dy) > 4) {
          this.drag.moved = true;
          this.pan(dx, dy);
          this.drag.x = e.clientX;
          this.drag.y = e.clientY;
        }
        return;
      }
      const key = this.pick(e.clientX, e.clientY);
      if (key !== this.hovered) {
        this.hovered = key;
        canvas.style.cursor = key ? "pointer" : "grab";
        this.syncRings();
        this.invalidate();
      }
    });
    on("pointerup", (e) => {
      const drag = this.drag;
      this.drag = null;
      if (drag?.moved) return;
      this.options.onSelect(this.pick(e.clientX, e.clientY));
    });
    on("pointerleave", () => {
      this.drag = null;
      if (this.hovered) {
        this.hovered = null;
        this.syncRings();
        this.invalidate();
      }
    });
    on(
      "wheel",
      (e) => {
        e.preventDefault();
        this.tween = null;
        this.framing = {
          target: this.framing.target,
          halfHeight: clampHalfHeight(this.framing.halfHeight * Math.exp(e.deltaY * 0.0012)),
        };
        this.applyFraming();
        this.invalidate();
      },
      { passive: false },
    );
    const lost = (e: Event) => {
      e.preventDefault();
      cancelAnimationFrame(this.raf);
      this.options.onFailure("The 3D view lost its graphics context.");
    };
    canvas.addEventListener("webglcontextlost", lost);
    this.listeners.push(() => {
      canvas.removeEventListener("webglcontextlost", lost);
    });
  }

  private pick(clientX: number, clientY: number): string | null {
    const rect = this.options.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const ndc = new Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(
      [...this.avatars.values()].map((a) => a.hit),
      false,
    );
    const key: unknown = hits[0]?.object.userData["agentKey"];
    return typeof key === "string" ? key : null;
  }

  private pan(dx: number, dy: number): void {
    const height = this.options.canvas.clientHeight || 1;
    const perPixel = (2 * this.framing.halfHeight) / height;
    const { right, up } = cameraBasis();
    this.tween = null;
    this.framing = {
      target: this.framing.target
        .clone()
        .addScaledVector(right, -dx * perPixel)
        .addScaledVector(up, dy * perPixel),
      halfHeight: this.framing.halfHeight,
    };
    this.applyFraming();
    this.invalidate();
  }

  // ------------------------------------------------------------------------ rendering

  private aspect(): number {
    const { clientWidth, clientHeight } = this.options.canvas;
    return clientHeight > 0 ? clientWidth / clientHeight : 1.5;
  }

  private resize(): void {
    const { canvas } = this.options;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    // Keep the current room (or the overview) framed after a resize.
    if (!this.tween) {
      this.framing = this.focused ? this.roomFraming(this.focused) : this.overviewFraming();
    }
    this.applyFraming();
    this.invalidate();
  }

  private applyFraming(): void {
    const { target, halfHeight } = this.framing;
    const aspect = this.aspect();
    Object.assign(this.camera, {
      left: -halfHeight * aspect,
      right: halfHeight * aspect,
      top: halfHeight,
      bottom: -halfHeight,
    });
    this.camera.position.copy(target).addScaledVector(VIEW_DIRECTION, CAMERA_DISTANCE);
    this.camera.lookAt(target);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  private invalidate(): void {
    if (!this.raf && !this.disposed) this.raf = requestAnimationFrame(this.frame);
  }

  private start(startedAt: number): void {
    this.raf = requestAnimationFrame((t) => {
      this.frame(t);
      this.readyMs = Math.round(performance.now() - startedAt);
    });
  }

  /**
   * One frame. Animations run continuously unless reduced motion is requested, in which case
   * frames are drawn only when something changes.
   */
  private readonly frame = (time: number): void => {
    this.raf = 0;
    if (this.disposed) return;
    this.timer.update(time);
    const dt = Math.min(this.timer.getDelta(), 0.1);
    const continuous = !this.options.reducedMotion;
    if (continuous && dt > 0) this.stats.push(dt * 1000);

    if (this.tween) {
      const t = Math.min(1, (performance.now() - this.tween.start) / CAMERA_TWEEN_MS);
      this.framing = blendFraming(this.tween.from, this.tween.to, t);
      this.applyFraming();
      if (t >= 1) this.tween = null;
    }
    if (continuous) {
      const pulse = 1 + 0.25 * Math.sin(this.timer.getElapsed() * 6);
      for (const avatar of this.avatars.values()) {
        avatar.mixer.update(dt);
        if (avatar.pulse) avatar.orbMesh.scale.setScalar(pulse);
      }
    }
    this.renderer.render(this.scene, this.camera);
    this.placeLabels();

    if (continuous || this.tween) this.raf = requestAnimationFrame(this.frame);
  };

  /** Position HTML labels over avatars and rooms (text only; written only when they move). */
  private placeLabels(): void {
    const { canvas } = this.options;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const toScreen = (v: Vector3) => {
      v.project(this.camera);
      return [Math.round((v.x * 0.5 + 0.5) * width), Math.round((-v.y * 0.5 + 0.5) * height)];
    };
    const v = new Vector3();
    for (const avatar of this.avatars.values()) {
      v.copy(avatar.root.position).y += AVATAR_HEAD_HEIGHT + 0.25;
      const [lx, ly] = toScreen(v);
      const position = `${String(lx)},${String(ly)}`;
      if (position !== avatar.lastLabel) {
        avatar.lastLabel = position;
        avatar.label.style.transform = `translate(${String(lx)}px, ${String(ly)}px) translate(-50%, -100%)`;
      }
      // Body centre in CSS pixels: where a click on the canvas selects this avatar.
      v.copy(avatar.root.position).y += AVATAR_BODY_HEIGHT;
      const [bx, by] = toScreen(v);
      const hit = `${String(bx)},${String(by)}`;
      if (hit !== avatar.lastHit) {
        avatar.lastHit = hit;
        avatar.label.dataset["x"] = String(bx);
        avatar.label.dataset["y"] = String(by);
      }
    }
    for (const room of this.rooms) {
      const [rx, ry] = toScreen(v.copy(room.anchor));
      const position = `${String(rx)},${String(ry)}`;
      if (position !== room.last) {
        room.last = position;
        room.element.style.transform = `translate(${String(rx)}px, ${String(ry)}px) translate(0, -50%)`;
      }
    }
  }
}

function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h;
}
