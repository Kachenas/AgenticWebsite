import { Vector3 } from "three";

import type { Bounds } from "./layout.js";

/**
 * Isometric-style orthographic framing (ARCHITECTURE.md §10). The camera looks at the floor
 * from the south-east, slightly steeper than true isometric so desks stay readable.
 */
export const VIEW_DIRECTION = new Vector3(1, 1.15, 1).normalize();
export const CAMERA_DISTANCE = 60;
export const MIN_HALF_HEIGHT = 2;
export const MAX_HALF_HEIGHT = 16;

export interface Framing {
  target: Vector3;
  /** Half the visible height in world units (orthographic frustum). */
  halfHeight: number;
}

/** Camera right and up vectors for the fixed view direction. */
export function cameraBasis(): { right: Vector3; up: Vector3 } {
  const forward = VIEW_DIRECTION.clone().negate();
  const right = new Vector3().crossVectors(forward, new Vector3(0, 1, 0)).normalize();
  const up = new Vector3().crossVectors(right, forward).normalize();
  return { right, up };
}

/** Smallest framing that shows `bounds` (and `height` of content above it) at `aspect`. */
export function frameBounds(bounds: Bounds, aspect: number, padding = 1.08, height = 2): Framing {
  const { right, up } = cameraBasis();
  const center = new Vector3((bounds.minX + bounds.maxX) / 2, 0, (bounds.minZ + bounds.maxZ) / 2);
  let minR = Infinity;
  let maxR = -Infinity;
  let minU = Infinity;
  let maxU = -Infinity;
  const p = new Vector3();
  for (const x of [bounds.minX, bounds.maxX])
    for (const z of [bounds.minZ, bounds.maxZ])
      for (const y of [0, height]) {
        p.set(x, y, z).sub(center);
        const r = p.dot(right);
        const u = p.dot(up);
        minR = Math.min(minR, r);
        maxR = Math.max(maxR, r);
        minU = Math.min(minU, u);
        maxU = Math.max(maxU, u);
      }
  const target = center
    .clone()
    .addScaledVector(right, (minR + maxR) / 2)
    .addScaledVector(up, (minU + maxU) / 2);
  const halfHeight = Math.max((maxU - minU) / 2, (maxR - minR) / 2 / Math.max(aspect, 0.1));
  return { target, halfHeight: clampHalfHeight(halfHeight * padding) };
}

export function clampHalfHeight(value: number): number {
  return Math.min(MAX_HALF_HEIGHT, Math.max(MIN_HALF_HEIGHT, value));
}

/** Ease between two framings; `t` in [0, 1]. */
export function blendFraming(from: Framing, to: Framing, t: number): Framing {
  const k = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
  return {
    target: from.target.clone().lerp(to.target, k),
    halfHeight: from.halfHeight + (to.halfHeight - from.halfHeight) * k,
  };
}
