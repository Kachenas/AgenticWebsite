import { describe, expect, it } from "vitest";

import { seededRandom } from "./character.js";
import { INTERACTION, lowerTier, pickQuality } from "./config.js";
import { LiftModel } from "./interaction.js";
import { buildLinks } from "./network.js";
import { computeFraming, FOV } from "./scene.js";
import {
  BUST_BOTTOM,
  BUST_BOUNDS,
  bustSdf,
  normalAt,
  projectToSurface,
  surfaceNets,
} from "./silhouette.js";

describe("bust distance field", () => {
  it("is negative inside the head, chest, and shoulders and positive outside", () => {
    expect(bustSdf(0, 0.64, 0)).toBeLessThan(0); // head
    expect(bustSdf(0, -0.4, 0)).toBeLessThan(0); // chest
    expect(bustSdf(0.6, -0.15, 0)).toBeLessThan(0); // shoulder
    expect(bustSdf(0, 0.3, 0)).toBeLessThan(0); // neck
    expect(bustSdf(0.5, 0.6, 0)).toBeGreaterThan(0); // beside the head
    expect(bustSdf(0, 1.3, 0)).toBeGreaterThan(0); // above
    expect(bustSdf(0, BUST_BOTTOM - 0.05, 0)).toBeGreaterThan(0); // below the cut
  });

  it("is mirror-symmetric and faces +z (the nose)", () => {
    expect(bustSdf(0.3, -0.2, 0.1)).toBeCloseTo(bustSdf(-0.3, -0.2, 0.1), 6);
    // The nose ridge sits on the centre line at the front only.
    expect(bustSdf(0, 0.6, 0.315)).toBeLessThan(0);
    expect(bustSdf(0.1, 0.6, 0.315)).toBeGreaterThan(0);
    expect(bustSdf(0, 0.6, -0.36)).toBeGreaterThan(0);
  });

  it("projects points onto the surface", () => {
    const [x, y, z] = projectToSurface(bustSdf, [0.2, 0.7, 0.5]);
    expect(Math.abs(bustSdf(x, y, z))).toBeLessThan(1e-3);
  });
});

describe("surface nets mesh", () => {
  const cell = 0.06;
  const mesh = surfaceNets(bustSdf, BUST_BOUNDS, cell);
  const v = (i: number) =>
    [
      mesh.positions[i * 3] ?? 0,
      mesh.positions[i * 3 + 1] ?? 0,
      mesh.positions[i * 3 + 2] ?? 0,
    ] as const;

  it("produces a substantial mesh whose vertices lie on the surface", () => {
    const count = mesh.positions.length / 3;
    expect(mesh.indices.length / 3).toBeGreaterThan(1_000);
    let worst = 0;
    for (let i = 0; i < count; i++) worst = Math.max(worst, Math.abs(bustSdf(...v(i))));
    expect(worst).toBeLessThan(cell * 0.25);
  });

  it("spans the bust: about 2.1 units tall, head on top, cut at the bottom", () => {
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 1; i < mesh.positions.length; i += 3) {
      minY = Math.min(minY, mesh.positions[i] ?? 0);
      maxY = Math.max(maxY, mesh.positions[i] ?? 0);
    }
    expect(minY).toBeGreaterThan(BUST_BOTTOM - cell);
    expect(maxY).toBeGreaterThan(0.95);
    expect(maxY - minY).toBeGreaterThan(2);
  });

  it("winds faces outward (counter-clockwise from outside), so front faces render", () => {
    let outward = 0;
    const faces = mesh.indices.length / 3;
    for (let f = 0; f < faces; f++) {
      const a = v(mesh.indices[f * 3] ?? 0);
      const b = v(mesh.indices[f * 3 + 1] ?? 0);
      const c = v(mesh.indices[f * 3 + 2] ?? 0);
      const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const n = [
        (e1[1] ?? 0) * (e2[2] ?? 0) - (e1[2] ?? 0) * (e2[1] ?? 0),
        (e1[2] ?? 0) * (e2[0] ?? 0) - (e1[0] ?? 0) * (e2[2] ?? 0),
        (e1[0] ?? 0) * (e2[1] ?? 0) - (e1[1] ?? 0) * (e2[0] ?? 0),
      ];
      const g = normalAt(
        bustSdf,
        (a[0] + b[0] + c[0]) / 3,
        (a[1] + b[1] + c[1]) / 3,
        (a[2] + b[2] + c[2]) / 3,
      );
      if ((n[0] ?? 0) * g[0] + (n[1] ?? 0) * g[1] + (n[2] ?? 0) * g[2] > 0) outward++;
    }
    expect(outward / faces).toBeGreaterThan(0.98);
  });
});

describe("neural network links", () => {
  it("links only nearby nodes, at most N per node, without duplicates", () => {
    const random = seededRandom(7);
    const count = 400;
    const positions = new Float32Array(count * 3).map(() => random());
    const radius = 0.15;
    const links = buildLinks(positions, radius, 3);
    expect(links.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    const degree = new Map<number, number>();
    for (let k = 0; k < links.length; k += 2) {
      const a = links[k] ?? 0;
      const b = links[k + 1] ?? 0;
      expect(a).not.toBe(b);
      expect(seen.has(`${String(a)}-${String(b)}`)).toBe(false);
      seen.add(`${String(a)}-${String(b)}`);
      const d = Math.hypot(
        (positions[a * 3] ?? 0) - (positions[b * 3] ?? 0),
        (positions[a * 3 + 1] ?? 0) - (positions[b * 3 + 1] ?? 0),
        (positions[a * 3 + 2] ?? 0) - (positions[b * 3 + 2] ?? 0),
      );
      expect(d).toBeLessThanOrEqual(radius + 1e-6);
      degree.set(a, (degree.get(a) ?? 0) + 1);
      degree.set(b, (degree.get(b) ?? 0) + 1);
    }
    // Each node starts at most 3 links; others may link to it, but never wildly many.
    expect(Math.max(...degree.values())).toBeLessThan(12);
  });
});

describe("cursor lift model", () => {
  const step = (model: LiftModel, seconds: number, dt = 1 / 60) => {
    for (let t = 0; t < seconds; t += dt) model.update(dt);
  };

  it("appears at the cursor, rises smoothly, and follows without jumping", () => {
    const model = new LiftModel();
    model.setTarget({ x: 0.1, y: 0.2, z: 0.3 });
    model.update(1 / 60);
    expect(model.live).toMatchObject({ x: 0.1, y: 0.2, z: 0.3 });
    expect(model.live.strength).toBeGreaterThan(0);
    expect(model.live.strength).toBeLessThan(0.2); // eased, not instant
    step(model, 1);
    expect(model.live.strength).toBeGreaterThan(0.95);

    model.setTarget({ x: 0.5, y: 0.2, z: 0.3 });
    model.update(1 / 60);
    expect(model.live.x).toBeGreaterThan(0.1);
    expect(model.live.x).toBeLessThan(0.2); // moves toward the cursor, no teleport
    step(model, 1);
    expect(model.live.x).toBeCloseTo(0.5, 3);
  });

  it("settles elastically after the cursor leaves (slower than it rose)", () => {
    const model = new LiftModel();
    model.setTarget({ x: 0, y: 0, z: 0 });
    step(model, 1);
    model.setTarget(null);
    step(model, 0.2);
    expect(model.live.strength).toBeGreaterThan(0.5);
    step(model, 3);
    expect(model.live.strength).toBe(0);
    expect(model.active).toBe(false);
  });

  it("leaves a decaying wake behind a moving cursor", () => {
    const model = new LiftModel();
    model.setTarget({ x: 0, y: 0, z: 0 });
    step(model, 0.5);
    for (let i = 1; i <= 30; i++) {
      model.setTarget({ x: i * 0.02, y: 0, z: 0 });
      model.update(1 / 60);
    }
    expect(model.trail.some((p) => p.strength > 0.1)).toBe(true);
    model.setTarget(null);
    step(model, 3);
    expect(model.trail.every((p) => p.strength === 0)).toBe(true);
  });

  it("runs a click pulse for its lifetime with a brief brightness boost", () => {
    const model = new LiftModel();
    model.trigger({ x: 0.1, y: 0, z: 0.2 });
    expect(model.pulse.age).toBe(0);
    expect(model.boost).toBe(1);
    step(model, INTERACTION.pulseLife / 2);
    expect(model.pulse.age).toBeGreaterThan(0);
    step(model, INTERACTION.pulseLife);
    expect(model.pulse.age).toBe(-1);
    expect(model.boost).toBeLessThan(0.05);
  });
});

describe("quality and framing", () => {
  it("starts phones and small screens on the low tier, big desktops high", () => {
    expect(pickQuality({ width: 390, devicePixelRatio: 3, coarsePointer: true })).toBe("low");
    expect(pickQuality({ width: 700, devicePixelRatio: 1, coarsePointer: false })).toBe("low");
    expect(pickQuality({ width: 1440, devicePixelRatio: 2, cores: 10, coarsePointer: false })).toBe(
      "high",
    );
    expect(pickQuality({ width: 1440, devicePixelRatio: 1, cores: 4, coarsePointer: false })).toBe(
      "medium",
    );
    expect(lowerTier("high")).toBe("medium");
    expect(lowerTier("low")).toBe("low");
  });

  it("places the entity right of centre on wide screens and fully in view", () => {
    for (const aspect of [1.2, 1.6, 2.4]) {
      const f = computeFraming(aspect);
      const halfWidth = Math.tan(((FOV / 2) * Math.PI) / 180) * f.distance * aspect;
      expect(f.x).toBeGreaterThan(0);
      expect(f.x + 0.95).toBeLessThanOrEqual(halfWidth);
      expect(f.textSide).toBeLessThan(0);
    }
  });

  it("centres it in the upper part on tall screens, fitting the width", () => {
    const f = computeFraming(390 / 844);
    const tanHalf = Math.tan(((FOV / 2) * Math.PI) / 180);
    expect(f.x).toBe(0);
    expect(f.y).toBeGreaterThan(0);
    expect(1.9).toBeLessThanOrEqual(2 * tanHalf * f.distance * (390 / 844));
  });
});
