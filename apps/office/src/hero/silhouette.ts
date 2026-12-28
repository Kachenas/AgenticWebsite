/**
 * The entity's form: a signed distance function (negative inside) for an abstract bust, and a
 * surface-nets mesher that turns it into a closed triangle mesh. Pure math, no WebGL, so it is
 * unit-tested and runs anywhere.
 */

export type Vec3 = [number, number, number];

const len3 = (x: number, y: number, z: number) => Math.sqrt(x * x + y * y + z * z);

/** Smooth minimum (polynomial): blends two shapes with a fillet of size `k`. */
export function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

/** Ellipsoid distance (bound, after Inigo Quilez): accurate near the surface. */
function ellipsoid(
  x: number,
  y: number,
  z: number,
  cx: number,
  cy: number,
  cz: number,
  rx: number,
  ry: number,
  rz: number,
): number {
  const qx = (x - cx) / rx;
  const qy = (y - cy) / ry;
  const qz = (z - cz) / rz;
  const k0 = len3(qx, qy, qz);
  const k1 = len3(qx / rx, qy / ry, qz / rz);
  return k1 === 0 ? -Math.min(rx, ry, rz) : (k0 * (k0 - 1)) / k1;
}

function capsule(
  x: number,
  y: number,
  z: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  r: number,
): number {
  const pax = x - ax;
  const pay = y - ay;
  const paz = z - az;
  const bax = bx - ax;
  const bay = by - ay;
  const baz = bz - az;
  const h = Math.min(
    Math.max((pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz), 0),
    1,
  );
  return len3(pax - bax * h, pay - bay * h, paz - baz * h) - r;
}

/** Bottom of the bust: the form is cut flat here (and faded out in the shaders). */
export const BUST_BOTTOM = -1.12;

/** Bounds of the bust, padded, for meshing. */
export const BUST_BOUNDS = { min: [-0.92, -1.2, -0.46] as Vec3, max: [0.92, 1.08, 0.46] as Vec3 };

/**
 * Abstract humanoid bust facing +z: cranium, jaw and a hint of a nose, neck, shoulders with
 * deltoids, chest, and the start of the upper arms, all blended so it reads as one organic form.
 */
export function bustSdf(x: number, y: number, z: number): number {
  const ax = Math.abs(x); // mirror symmetry

  const cranium = smin(
    ellipsoid(x, y, z, 0, 0.64, 0, 0.27, 0.35, 0.3),
    ellipsoid(x, y, z, 0, 0.71, -0.06, 0.27, 0.3, 0.28),
    0.1,
  );
  const jaw = ellipsoid(x, y, z, 0, 0.47, 0.07, 0.19, 0.17, 0.2);
  const nose = ellipsoid(x, y, z, 0, 0.6, 0.28, 0.035, 0.08, 0.05);
  const head = smin(smin(cranium, jaw, 0.12), nose, 0.05);

  const neck = capsule(x, y, z, 0, 0.1, -0.03, 0, 0.45, -0.01, 0.12);

  const torso = ellipsoid(x, y, z, 0, -0.56, 0, 0.58, 0.66, 0.3);
  const chest = ellipsoid(ax, y, z, 0.16, -0.32, 0.07, 0.3, 0.3, 0.25);
  const shoulders = capsule(x, y, z, -0.5, -0.12, -0.02, 0.5, -0.12, -0.02, 0.16);
  const deltoid = ellipsoid(ax, y, z, 0.64, -0.2, -0.01, 0.17, 0.2, 0.17);
  const arm = capsule(ax, y, z, 0.67, -0.25, -0.01, 0.71, -1.0, 0.0, 0.13);

  let body = smin(torso, chest, 0.2);
  body = smin(body, shoulders, 0.22);
  body = smin(body, deltoid, 0.1);
  body = smin(body, arm, 0.08);

  let d = smin(head, neck, 0.1);
  d = smin(d, body, 0.16);
  return Math.max(d, BUST_BOTTOM - y);
}

const EPS = 0.0015;

/** Gradient of the distance field (central differences), not normalized. */
export function gradient(sdf: SdfFn, x: number, y: number, z: number): Vec3 {
  return [
    sdf(x + EPS, y, z) - sdf(x - EPS, y, z),
    sdf(x, y + EPS, z) - sdf(x, y - EPS, z),
    sdf(x, y, z + EPS) - sdf(x, y, z - EPS),
  ];
}

export function normalAt(sdf: SdfFn, x: number, y: number, z: number): Vec3 {
  const [gx, gy, gz] = gradient(sdf, x, y, z);
  const l = len3(gx, gy, gz) || 1;
  return [gx / l, gy / l, gz / l];
}

/** Move a point onto the surface along the gradient (Newton steps). */
export function projectToSurface(sdf: SdfFn, p: Vec3, steps = 3): Vec3 {
  let [x, y, z] = p;
  for (let s = 0; s < steps; s++) {
    const d = sdf(x, y, z);
    const [gx, gy, gz] = gradient(sdf, x, y, z);
    const g2 = (gx * gx + gy * gy + gz * gz) / (4 * EPS * EPS);
    if (g2 === 0) break;
    const scale = d / g2 / (2 * EPS);
    x -= gx * scale;
    y -= gy * scale;
    z -= gz * scale;
  }
  return [x, y, z];
}

export type SdfFn = (x: number, y: number, z: number) => number;

export interface SurfaceMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

/**
 * Naive surface nets: one vertex per grid cell that the surface crosses (the mean of its edge
 * crossings, then projected onto the surface), and one quad per crossed grid edge. Produces a
 * closed, consistently wound mesh (counter-clockwise when seen from outside).
 */
export function surfaceNets(
  sdf: SdfFn,
  bounds: { min: Vec3; max: Vec3 },
  cell: number,
): SurfaceMesh {
  const [x0, y0, z0] = bounds.min;
  const gx = Math.ceil((bounds.max[0] - x0) / cell) + 1;
  const gy = Math.ceil((bounds.max[1] - y0) / cell) + 1;
  const gz = Math.ceil((bounds.max[2] - z0) / cell) + 1;

  const field = new Float32Array(gx * gy * gz);
  const at = (i: number, j: number, k: number) => i + gx * (j + gy * k);
  for (let k = 0; k < gz; k++)
    for (let j = 0; j < gy; j++)
      for (let i = 0; i < gx; i++)
        field[at(i, j, k)] = sdf(x0 + i * cell, y0 + j * cell, z0 + k * cell);

  // Cells are indexed by their lowest corner; -1 means "no vertex".
  const cellVertex = new Int32Array(gx * gy * gz).fill(-1);
  const positions: number[] = [];
  const corners: [number, number, number][] = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [1, 1, 0],
    [0, 0, 1],
    [1, 0, 1],
    [0, 1, 1],
    [1, 1, 1],
  ];
  const edges: [number, number][] = [
    [0, 1],
    [2, 3],
    [4, 5],
    [6, 7],
    [0, 2],
    [1, 3],
    [4, 6],
    [5, 7],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
  ];
  const values = new Float32Array(8);

  for (let k = 0; k < gz - 1; k++)
    for (let j = 0; j < gy - 1; j++)
      for (let i = 0; i < gx - 1; i++) {
        let inside = 0;
        for (const [c, [di, dj, dk]] of corners.entries()) {
          const v = field[at(i + di, j + dj, k + dk)] ?? 0;
          values[c] = v;
          if (v < 0) inside++;
        }
        if (inside === 0 || inside === 8) continue;
        let sx = 0;
        let sy = 0;
        let sz = 0;
        let n = 0;
        for (const [a, b] of edges) {
          const va = values[a] ?? 0;
          const vb = values[b] ?? 0;
          if (va < 0 === vb < 0) continue;
          const t = va / (va - vb);
          const ca = corners[a];
          const cb = corners[b];
          if (!ca || !cb) continue;
          sx += ca[0] + (cb[0] - ca[0]) * t;
          sy += ca[1] + (cb[1] - ca[1]) * t;
          sz += ca[2] + (cb[2] - ca[2]) * t;
          n++;
        }
        const p = projectToSurface(
          sdf,
          [x0 + (i + sx / n) * cell, y0 + (j + sy / n) * cell, z0 + (k + sz / n) * cell],
          2,
        );
        cellVertex[at(i, j, k)] = positions.length / 3;
        positions.push(p[0], p[1], p[2]);
      }

  const indices: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) indices.push(a, c, b, a, d, c);
    else indices.push(a, b, c, a, c, d);
  };
  const cv = (i: number, j: number, k: number) => cellVertex[at(i, j, k)] ?? -1;

  for (let k = 0; k < gz; k++)
    for (let j = 0; j < gy; j++)
      for (let i = 0; i < gx; i++) {
        const inside = (field[at(i, j, k)] ?? 0) < 0;
        // Edge along +x: shared by the four cells around it in the y-z plane (normal +x).
        if (i < gx - 1 && j > 0 && k > 0 && j < gy - 1 && k < gz - 1) {
          if (inside !== (field[at(i + 1, j, k)] ?? 0) < 0)
            quad(cv(i, j - 1, k - 1), cv(i, j, k - 1), cv(i, j, k), cv(i, j - 1, k), !inside);
        }
        // Edge along +y: cells around it in the z-x plane (normal +y).
        if (j < gy - 1 && i > 0 && k > 0 && i < gx - 1 && k < gz - 1) {
          if (inside !== (field[at(i, j + 1, k)] ?? 0) < 0)
            quad(cv(i - 1, j, k - 1), cv(i - 1, j, k), cv(i, j, k), cv(i, j, k - 1), !inside);
        }
        // Edge along +z: cells around it in the x-y plane (normal +z).
        if (k < gz - 1 && i > 0 && j > 0 && i < gx - 1 && j < gy - 1) {
          if (inside !== (field[at(i, j, k + 1)] ?? 0) < 0)
            quad(cv(i - 1, j - 1, k), cv(i, j - 1, k), cv(i, j, k), cv(i - 1, j, k), !inside);
        }
      }

  const normals = new Float32Array(positions.length);
  for (let v = 0; v < positions.length; v += 3) {
    const nrm = normalAt(sdf, positions[v] ?? 0, positions[v + 1] ?? 0, positions[v + 2] ?? 0);
    normals[v] = nrm[0];
    normals[v + 1] = nrm[1];
    normals[v + 2] = nrm[2];
  }
  return {
    positions: new Float32Array(positions),
    normals,
    indices: new Uint32Array(indices),
  };
}
