import {
  Color,
  Group,
  Matrix4,
  NoToneMapping,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";

import { createEntity, type Entity } from "./character.js";
import {
  ANIMATION,
  INTERACTION,
  lowerTier,
  PALETTE,
  QUALITY,
  type QualitySettings,
  type QualityTier,
} from "./config.js";
import { createEnvironment, type Environment } from "./environment.js";
import { LiftModel } from "./interaction.js";
import { createPostProcessing, type PostProcessing } from "./postprocessing.js";
import { bustSdf, projectToSurface } from "./silhouette.js";

export const FOV = 30;
/** Entity height in world units (bust plus floor ring). */
const ENTITY_HEIGHT = 2.3;
const ENTITY_WIDTH = 1.9;

export interface Framing {
  distance: number;
  /** Where the entity sits, in world units at its depth. */
  x: number;
  y: number;
  /** World x left of which background streams dim (the copy's side); very negative: none. */
  textSide: number;
}

/**
 * Wide screens: the entity fills ~80% of the height, right of centre (its centre near 63% of
 * the width), leaving the left for the copy. Tall screens: it fits the width and sits in the
 * upper part, with the copy below.
 */
export function computeFraming(aspect: number, fov = FOV): Framing {
  const tanHalf = Math.tan(((fov / 2) * Math.PI) / 180);
  if (aspect >= 1.1) {
    const distance = ENTITY_HEIGHT / (0.8 * 2 * tanHalf);
    const halfWidth = tanHalf * distance * aspect;
    const x = Math.min(0.27 * halfWidth, halfWidth * 0.97 - ENTITY_WIDTH / 2);
    // Streams live ~7 units behind the entity: dim those left of ~45% of the screen there.
    const streamHalfWidth = tanHalf * (distance + 7) * aspect;
    return { distance, x, y: -0.02, textSide: -0.1 * streamHalfWidth };
  }
  const byHeight = ENTITY_HEIGHT / (0.52 * 2 * tanHalf);
  const byWidth = ENTITY_WIDTH / (0.84 * 2 * tanHalf * aspect);
  const distance = Math.max(byHeight, byWidth);
  // Centre the entity ~30% above the middle of the screen; the copy fills the bottom.
  return { distance, x: 0, y: 0.3 * tanHalf * distance, textSide: -100 };
}

export interface HeroStats {
  fps: number;
  tier: QualityTier;
  bloom: boolean;
  pixelRatio: number;
  particles: number;
  links: number;
  triangles: number;
}

export interface HeroSceneOptions {
  canvas: HTMLCanvasElement;
  tier: QualityTier;
  reducedMotion: boolean;
  /** Lower quality automatically when frames are slow (default). Off: keep the chosen tier. */
  adaptive?: boolean;
  onStats?: (stats: HeroStats) => void;
  onFailure?: (message: string) => void;
}

/**
 * The hero's Three.js scene. Owns every WebGL resource it creates and releases them all in
 * `dispose()`. Rendering pauses while the tab is hidden or the canvas is off-screen.
 */
export class HeroScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(FOV, 1, 0.1, 60);
  private readonly stage = new Group();
  private readonly entity: Entity;
  private readonly environment: Environment;
  private post: PostProcessing | null = null;
  private quality: QualitySettings;
  private pixelRatio = 1;

  private readonly lift = new LiftModel();
  private readonly raycaster = new Raycaster();
  private readonly pointer = new Vector2();
  private pointerInside = false;
  private readonly parallax = new Vector2();
  private readonly rest = new Vector2();

  private raf = 0;
  private running = false;
  private visible = true;
  private lastFrame = 0;
  private time = 0;
  private nextGlitch = 3;
  private glitchUntil = -1;
  private readonly frameTimes: number[] = [];
  private framesSinceCheck = 0;
  private warmup = 1.5;
  private statsTimer = 0;
  private fps = 0;

  private readonly resizeObserver: ResizeObserver;
  private readonly intersection: IntersectionObserver;
  private readonly tmp = new Vector3();
  private readonly inverse = new Matrix4();

  constructor(private readonly options: HeroSceneOptions) {
    this.quality = QUALITY[options.tier];
    const { canvas } = options;
    this.renderer = new WebGLRenderer({
      canvas,
      // Every tier: without it, thin lines crawl as the surface moves (worst under the cursor).
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
    });
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = NoToneMapping;

    this.entity = createEntity(this.quality);
    this.environment = createEnvironment(this.quality);
    this.stage.add(this.entity.group, this.environment.floor);
    this.scene.add(this.environment.group, this.stage);
    if (this.quality.bloom)
      this.post = createPostProcessing(this.renderer, this.scene, this.camera);
    this.applyClearColor();

    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointerleave", this.onPointerLeave);
    canvas.addEventListener("pointercancel", this.onPointerLeave);
    canvas.addEventListener("webglcontextlost", this.onContextLost);
    document.addEventListener("visibilitychange", this.onVisibility);

    this.resizeObserver = new ResizeObserver(() => {
      this.resize();
    });
    this.resizeObserver.observe(canvas);
    this.intersection = new IntersectionObserver((entries) => {
      this.visible = entries.some((e) => e.isIntersecting);
      this.updateRunning();
    });
    this.intersection.observe(canvas);
    this.resize();
  }

  get stats(): HeroStats {
    return {
      fps: this.fps,
      tier: this.quality.tier,
      bloom: this.post !== null,
      pixelRatio: this.pixelRatio,
      particles: this.entity.counts.particles,
      links: this.entity.counts.links,
      triangles: this.entity.counts.triangles,
    };
  }

  start(): void {
    this.updateRunning();
  }

  dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    const { canvas } = this.options;
    canvas.removeEventListener("pointermove", this.onPointerMove);
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    canvas.removeEventListener("pointerup", this.onPointerUp);
    canvas.removeEventListener("pointerleave", this.onPointerLeave);
    canvas.removeEventListener("pointercancel", this.onPointerLeave);
    canvas.removeEventListener("webglcontextlost", this.onContextLost);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.resizeObserver.disconnect();
    this.intersection.disconnect();
    this.post?.dispose();
    this.entity.dispose();
    this.environment.dispose();
    this.renderer.dispose();
    // Release the GPU context now rather than at garbage collection: browsers cap live contexts,
    // and revisiting the page must not exhaust them. (The lost-context listener is already gone.)
    this.renderer.forceContextLoss();
  }

  /**
   * three converts the clear colour to sRGB when clearing. That is right on screen, but the
   * post-processing chain clears a linear buffer that the output pass converts again, which
   * would lift #03050B to slate. There, pre-compensate so both paths show the same near-black.
   */
  private applyClearColor(): void {
    const color = new Color(PALETTE.background);
    if (this.post) color.convertSRGBToLinear();
    this.renderer.setClearColor(color, 1);
  }

  // ---------------------------------------------------------------- layout

  private resize(): void {
    const { canvas } = this.options;
    const width = Math.max(1, canvas.clientWidth);
    const height = Math.max(1, canvas.clientHeight);
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, this.quality.maxPixelRatio);
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(width, height, false);
    this.post?.setSize(width, height, this.pixelRatio);

    const aspect = width / height;
    const framing = computeFraming(aspect);
    this.camera.aspect = aspect;
    this.camera.position.set(0, 0, framing.distance);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateProjectionMatrix();
    this.stage.position.set(framing.x, framing.y, 0);

    this.entity.pixelRatio.value = this.pixelRatio;
    this.entity.depthCenter.value = framing.distance;
    // Particle size scales with the canvas, so the entity looks the same at any resolution.
    this.entity.particleSize.value = 11 * Math.min(1.4, Math.max(0.7, height / 900));
    this.environment.uniforms.uPixelRatio.value = this.pixelRatio;
    this.environment.uniforms.uTextSide.value = framing.textSide;
    this.render();
  }

  // ---------------------------------------------------------------- input

  private setPointer(event: PointerEvent): void {
    const rect = this.options.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.pointerInside = true;
  }

  private readonly onPointerMove = (event: PointerEvent) => {
    this.setPointer(event);
  };

  private readonly onPointerDown = (event: PointerEvent) => {
    this.setPointer(event);
    const hit = this.surfacePoint();
    if (hit) {
      this.lift.trigger(hit.point);
      this.lift.setTarget(hit.point, hit.weight);
    }
  };

  private readonly onPointerUp = (event: PointerEvent) => {
    // Touch has no hover: let the lift settle after the finger lifts.
    if (event.pointerType !== "mouse") this.onPointerLeave();
  };

  private readonly onPointerLeave = () => {
    this.pointerInside = false;
    this.lift.setTarget(null);
  };

  private readonly onContextLost = (event: Event) => {
    event.preventDefault();
    this.running = false;
    this.options.onFailure?.("The graphics context was lost.");
  };

  private readonly onVisibility = () => {
    this.updateRunning();
  };

  /**
   * The point on the entity under the cursor, in its local space. A direct hit lifts fully;
   * a cursor just off the silhouette attracts the nearest surface point more gently.
   */
  private surfacePoint(): { point: Vector3; weight: number } | null {
    this.stage.updateMatrixWorld();
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObject(this.entity.surface, false);
    const group = this.entity.group;
    const first = hits[0];
    if (first) return { point: group.worldToLocal(first.point.clone()), weight: 1 };

    // Near miss: where the ray crosses the entity's mid-plane, measured against the form.
    this.inverse.copy(group.matrixWorld).invert();
    const origin = this.tmp.copy(this.raycaster.ray.origin).applyMatrix4(this.inverse);
    const direction = this.raycaster.ray.direction
      .clone()
      .transformDirection(this.inverse)
      .normalize();
    if (Math.abs(direction.z) < 1e-4) return null;
    const t = -origin.z / direction.z;
    const onPlane = origin.clone().addScaledVector(direction, t);
    const distance = bustSdf(onPlane.x, onPlane.y, onPlane.z);
    if (distance > INTERACTION.proximity) return null;
    const [x, y, z] = projectToSurface(bustSdf, [onPlane.x, onPlane.y, onPlane.z]);
    const closeness = 1 - distance / INTERACTION.proximity;
    // Continuous with a direct hit (weight 1 at the silhouette), so a cursor near the edge
    // never steps between strengths as the body sways under it.
    return { point: new Vector3(x, y, z), weight: closeness * closeness };
  }

  // ---------------------------------------------------------------- loop

  private updateRunning(): void {
    const shouldRun = this.visible && !document.hidden;
    if (shouldRun && !this.running) {
      this.running = true;
      this.lastFrame = performance.now();
      this.raf = requestAnimationFrame(this.frame);
    } else if (!shouldRun && this.running) {
      this.running = false;
      cancelAnimationFrame(this.raf);
    }
  }

  private readonly frame = (now: number) => {
    if (!this.running) return;
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    this.update(dt);
    this.render();
    this.measure(dt);
    this.raf = requestAnimationFrame(this.frame);
  };

  private update(dt: number): void {
    const motion = this.options.reducedMotion ? ANIMATION.reducedMotionScale : 1;
    this.time += dt * motion;
    const t = this.time;
    const u = this.entity.uniforms;

    // Idle sway plus a gentle turn toward the cursor.
    const target = this.pointerInside ? this.pointer : this.rest;
    this.parallax.lerp(target, 1 - Math.exp(-2.5 * dt));
    const sway = Math.sin((t / ANIMATION.swayPeriod) * Math.PI * 2) * ANIMATION.sway;
    this.entity.group.rotation.set(-this.parallax.y * 0.06, sway + this.parallax.x * 0.14, 0);

    // Cursor: find the surface point while the pointer is over the canvas.
    if (this.pointerInside) {
      const hit = this.surfacePoint();
      this.lift.setTarget(hit?.point ?? null, hit?.weight ?? 0);
    }
    this.lift.update(dt);
    const { live, trail } = this.lift;
    u.uLift.value[0]?.set(live.x, live.y, live.z, live.strength);
    trail.forEach((p, i) => u.uLift.value[i + 1]?.set(p.x, p.y, p.z, p.strength));
    const pulse = this.lift.pulse;
    u.uPulse.value.set(pulse.x, pulse.y, pulse.z, pulse.age);
    u.uBoost.value = this.lift.boost;

    // Occasional holographic glitch (never with reduced motion).
    if (!this.options.reducedMotion && t > this.nextGlitch) {
      this.glitchUntil = t + 0.12 + Math.random() * 0.1;
      u.uGlitchY.value = -0.8 + Math.random() * 1.7;
      this.nextGlitch = t + ANIMATION.glitchEvery * (0.6 + Math.random() * 0.8);
    }
    u.uGlitch.value = t < this.glitchUntil ? 1 : 0;

    // Vertical scan sweep over the body, then a pause.
    const sweep = (t % ANIMATION.scanEvery) / 1.8;
    u.uScanY.value = sweep <= 1 ? 1.15 - sweep * 2.4 : -10;
    u.uTime.value = t;

    this.entity.group.updateMatrixWorld();
    u.uCamLocal.value.copy(this.entity.group.worldToLocal(this.tmp.copy(this.camera.position)));

    this.environment.uniforms.uTime.value = t;
    this.environment.uniforms.uFloorPulse.value = this.lift.boost;
    const screenScan = (t % 9) / 2.4;
    this.post?.setTime(t, screenScan <= 1 ? 1.1 - screenScan * 1.2 : -1);
  }

  private render(): void {
    if (this.post) this.post.render();
    else this.renderer.render(this.scene, this.camera);
  }

  /**
   * Adaptive quality: after warming up, if frames average slower than ~45 fps, drop bloom
   * first, then resolution, then the tier's pixel-ratio cap. Stats are reported twice a second.
   */
  private measure(dt: number): void {
    this.frameTimes.push(dt);
    if (this.frameTimes.length > 60) this.frameTimes.shift();
    const average = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
    this.fps = average > 0 ? Math.round(1 / average) : 0;

    this.warmup -= dt;
    this.framesSinceCheck++;
    if (this.warmup <= 0 && this.framesSinceCheck >= 90 && this.frameTimes.length >= 60) {
      this.framesSinceCheck = 0;
      if (average > 1 / 45 && this.options.adaptive !== false) this.degrade();
    }

    this.statsTimer += dt;
    if (this.statsTimer >= 0.5) {
      this.statsTimer = 0;
      this.options.onStats?.(this.stats);
    }
  }

  private degrade(): void {
    if (this.post) {
      this.post.dispose();
      this.post = null;
      this.applyClearColor();
    } else if (this.quality.tier !== "low") {
      this.quality = {
        ...QUALITY[lowerTier(this.quality.tier)],
        tier: lowerTier(this.quality.tier),
      };
    } else return;
    this.frameTimes.length = 0;
    this.resize();
  }
}
