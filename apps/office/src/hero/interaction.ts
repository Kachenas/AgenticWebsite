import { INTERACTION } from "./config.js";

/**
 * Cursor interaction state, independent of WebGL. The scene feeds it the surface point under
 * the cursor (in the entity's local space) each frame; it produces up to three lift points for
 * the shaders: slot 0 follows the cursor, slots 1–2 are a decaying wake left by its movement.
 * Everything is eased with frame-rate independent exponential smoothing, so nothing jumps.
 */
export const LIFT_SLOTS = 3;

export interface LiftPoint {
  x: number;
  y: number;
  z: number;
  /** 0..1: how strongly this point lifts the surface. */
  strength: number;
}

export interface Pulse {
  x: number;
  y: number;
  z: number;
  /** Seconds since the click; negative when no pulse is running. */
  age: number;
}

const ease = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);

export class LiftModel {
  /** Slot 0: the live point under the cursor. */
  readonly live: LiftPoint = { x: 0, y: 0, z: 0, strength: 0 };
  /** Slots 1..: the decaying wake. */
  readonly trail: LiftPoint[] = Array.from({ length: LIFT_SLOTS - 1 }, () => ({
    x: 0,
    y: 0,
    z: 0,
    strength: 0,
  }));
  readonly pulse: Pulse = { x: 0, y: 0, z: 0, age: -1 };
  /** Brief brightness boost after a click (decays to 0). */
  boost = 0;

  private target: { x: number; y: number; z: number; weight: number } | null = null;
  private hasPosition = false;
  private sinceTrailMs = 0;
  private nextTrailSlot = 0;
  private lastTrail = { x: 0, y: 0, z: 0 };

  /**
   * Set where the cursor touches the entity. `weight` < 1 for a cursor near, not on, the body.
   * `null` when the cursor is away: the lift settles back slowly where it was.
   */
  setTarget(point: { x: number; y: number; z: number } | null, weight = 1): void {
    this.target = point ? { ...point, weight: Math.max(0, Math.min(1, weight)) } : null;
  }

  /** Start a pulse ring at a surface point (click or tap). */
  trigger(point: { x: number; y: number; z: number }): void {
    this.pulse.x = point.x;
    this.pulse.y = point.y;
    this.pulse.z = point.z;
    this.pulse.age = 0;
    this.boost = 1;
  }

  /** All lift points in shader slot order: live first, then the wake. */
  get points(): LiftPoint[] {
    return [this.live, ...this.trail];
  }

  get active(): boolean {
    return (
      this.target !== null ||
      this.points.some((p) => p.strength > 0.001) ||
      this.pulse.age >= 0 ||
      this.boost > 0.001
    );
  }

  update(dt: number): void {
    const live = this.live;
    const target = this.target;
    if (target) {
      if (!this.hasPosition) {
        // First contact: appear at the cursor instead of sliding in from the origin.
        live.x = target.x;
        live.y = target.y;
        live.z = target.z;
        this.lastTrail = { x: target.x, y: target.y, z: target.z };
        this.hasPosition = true;
      } else {
        const f = ease(INTERACTION.follow, dt);
        live.x += (target.x - live.x) * f;
        live.y += (target.y - live.y) * f;
        live.z += (target.z - live.z) * f;
      }
      live.strength += (target.weight - live.strength) * ease(INTERACTION.rise, dt);
      this.dropTrail(dt);
    } else {
      live.strength += (0 - live.strength) * ease(INTERACTION.settle, dt);
      if (live.strength < 0.002) {
        live.strength = 0;
        this.hasPosition = false;
      }
    }

    for (const p of this.trail) {
      p.strength *= Math.exp(-INTERACTION.trailDecay * dt);
      if (p.strength < 0.002) p.strength = 0;
    }

    if (this.pulse.age >= 0) {
      this.pulse.age += dt;
      if (this.pulse.age > INTERACTION.pulseLife) this.pulse.age = -1;
    }
    this.boost *= Math.exp(-2.2 * dt);
    if (this.boost < 0.001) this.boost = 0;
  }

  /** Leave a wake point behind a moving cursor so the membrane ripples where it has been. */
  private dropTrail(dt: number): void {
    const live = this.live;
    this.sinceTrailMs += dt * 1000;
    const moved = Math.hypot(
      live.x - this.lastTrail.x,
      live.y - this.lastTrail.y,
      live.z - this.lastTrail.z,
    );
    if (this.sinceTrailMs < INTERACTION.trailEveryMs || moved < INTERACTION.radius * 0.35) return;
    const slot = this.trail[this.nextTrailSlot];
    if (!slot) return;
    slot.x = this.lastTrail.x;
    slot.y = this.lastTrail.y;
    slot.z = this.lastTrail.z;
    slot.strength = live.strength * 0.6;
    this.nextTrailSlot = (this.nextTrailSlot + 1) % this.trail.length;
    this.lastTrail = { x: live.x, y: live.y, z: live.z };
    this.sinceTrailMs = 0;
  }
}
