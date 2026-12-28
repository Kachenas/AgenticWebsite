import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  FrontSide,
  Group,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  Points,
  ShaderMaterial,
  Vector3,
  Vector4,
  type IUniform,
} from "three";
import { MeshSurfaceSampler } from "three/examples/jsm/math/MeshSurfaceSampler.js";

import { ANIMATION, INTERACTION, PALETTE, type QualitySettings } from "./config.js";
import { buildLinks } from "./network.js";
import {
  hologramFragment,
  hologramVertex,
  networkFragment,
  networkVertex,
  particleFragment,
  particleVertex,
  wireFragment,
} from "./shaders/layers.js";
import { BUST_BOTTOM, BUST_BOUNDS, bustSdf, surfaceNets, type SurfaceMesh } from "./silhouette.js";

/** Deterministic random numbers, so the entity is the same on every load (and in tests). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Uniforms shared by every entity layer (one object per uniform, so one update reaches all). */
export interface EntityUniforms extends Record<string, IUniform> {
  uTime: IUniform<number>;
  uMorph: IUniform<number>;
  uLift: IUniform<Vector4[]>;
  uLiftRadius: IUniform<number>;
  uLiftHeight: IUniform<number>;
  uCamLocal: IUniform<Vector3>;
  uPulse: IUniform<Vector4>;
  uPulseSpeed: IUniform<number>;
  uPulseLife: IUniform<number>;
  uBoost: IUniform<number>;
  uGlitch: IUniform<number>;
  uGlitchY: IUniform<number>;
  uBottom: IUniform<number>;
  uScanY: IUniform<number>;
  uCyan: IUniform<Color>;
  uBlue: IUniform<Color>;
  uViolet: IUniform<Color>;
  uMagenta: IUniform<Color>;
  uWhite: IUniform<Color>;
}

export function createEntityUniforms(): EntityUniforms {
  return {
    uTime: { value: 0 },
    uMorph: { value: ANIMATION.morph },
    uLift: { value: [new Vector4(), new Vector4(), new Vector4()] },
    uLiftRadius: { value: INTERACTION.radius },
    uLiftHeight: { value: INTERACTION.lift },
    uCamLocal: { value: new Vector3(0, 0, 5) },
    uPulse: { value: new Vector4(0, 0, 0, -1) },
    uPulseSpeed: { value: INTERACTION.pulseSpeed },
    uPulseLife: { value: INTERACTION.pulseLife },
    uBoost: { value: 0 },
    uGlitch: { value: 0 },
    uGlitchY: { value: 0 },
    uBottom: { value: BUST_BOTTOM },
    uScanY: { value: -10 },
    uCyan: { value: new Color(PALETTE.cyan) },
    uBlue: { value: new Color(PALETTE.blue) },
    uViolet: { value: new Color(PALETTE.violet) },
    uMagenta: { value: new Color(PALETTE.magenta) },
    uWhite: { value: new Color(PALETTE.white) },
  };
}

function toGeometry(mesh: SurfaceMesh): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(mesh.positions, 3));
  geometry.setAttribute("normal", new BufferAttribute(mesh.normals, 3));
  geometry.setIndex(new BufferAttribute(mesh.indices, 1));
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
  return geometry;
}

/** Additive, premultiplied, no depth writes: luminous layers that never hide each other. */
function glowMaterial(
  vertexShader: string,
  fragmentShader: string,
  uniforms: Record<string, IUniform>,
  extra: Partial<ShaderMaterial> = {},
): ShaderMaterial {
  const material = new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: FrontSide,
  });
  material.premultipliedAlpha = true;
  Object.assign(material, extra);
  return material;
}

export interface Entity {
  group: Group;
  uniforms: EntityUniforms;
  /** The holographic surface; also the raycast target for the cursor (its CPU geometry). */
  surface: Mesh;
  particleSize: IUniform<number>;
  pixelRatio: IUniform<number>;
  depthCenter: IUniform<number>;
  counts: { triangles: number; particles: number; links: number };
  dispose(): void;
}

export function createEntity(quality: QualitySettings): Entity {
  const random = seededRandom(0x5eed);
  const uniforms = createEntityUniforms();
  const opacity = (value: number) => ({ uOpacity: { value } });

  // 1. Core geometry: the holographic surface, from the distance field.
  const surfaceGeometry = toGeometry(surfaceNets(bustSdf, BUST_BOUNDS, quality.hullCell));
  const surface = new Mesh(
    surfaceGeometry,
    glowMaterial(hologramVertex, hologramFragment, { ...uniforms, ...opacity(1) }),
  );
  surface.renderOrder = 1;

  // Holographic layer: a coarser mesh drawn as a wireframe, so it reads as geometry.
  const wireGeometry = toGeometry(surfaceNets(bustSdf, BUST_BOUNDS, quality.wireCell));
  const wire = new Mesh(
    wireGeometry,
    glowMaterial(hologramVertex, wireFragment, { ...uniforms, ...opacity(1) }, { wireframe: true }),
  );
  wire.renderOrder = 2;

  // 2. Particle surface: luminous nodes first (they carry the network), then fine particles.
  // setRandomGenerator exists in three's sampler but is missing from its type definitions.
  const sampler = (
    new MeshSurfaceSampler(surface) as MeshSurfaceSampler & {
      setRandomGenerator(fn: () => number): MeshSurfaceSampler;
    }
  )
    .setRandomGenerator(random)
    .build();
  const total = quality.nodes + quality.surfaceParticles;
  const positions = new Float32Array(total * 3);
  const normals = new Float32Array(total * 3);
  const seeds = new Float32Array(total);
  const scales = new Float32Array(total);
  const p = new Vector3();
  const n = new Vector3();
  for (let i = 0; i < total; i++) {
    sampler.sample(p, n);
    positions.set([p.x, p.y, p.z], i * 3);
    normals.set([n.x, n.y, n.z], i * 3);
    seeds[i] = random();
    scales[i] = i < quality.nodes ? 1.7 + random() * 1.1 : 0.55 + Math.pow(random(), 2.2) * 1.0;
  }
  const particleGeometry = new BufferGeometry();
  particleGeometry.setAttribute("position", new BufferAttribute(positions, 3));
  particleGeometry.setAttribute("normal", new BufferAttribute(normals, 3));
  particleGeometry.setAttribute("aSeed", new BufferAttribute(seeds, 1));
  particleGeometry.setAttribute("aScale", new BufferAttribute(scales, 1));
  particleGeometry.boundingSphere = surfaceGeometry.boundingSphere?.clone() ?? null;
  const particleSize = { value: 12 };
  const pixelRatio = { value: 1 };
  const depthCenter = { value: 5 };
  const particles = new Points(
    particleGeometry,
    glowMaterial(particleVertex, particleFragment, {
      ...uniforms,
      uSize: particleSize,
      uPixelRatio: pixelRatio,
      uDepthCenter: depthCenter,
    }),
  );
  particles.renderOrder = 4;

  // 3. Neural network: links between nearby nodes, deformed with the surface.
  const nodePositions = positions.subarray(0, quality.nodes * 3);
  const links = buildLinks(nodePositions, quality.linkRadius, quality.linksPerNode);
  const segments = links.length / 2;
  const linePositions = new Float32Array(segments * 6);
  const lineNormals = new Float32Array(segments * 6);
  const lineSeeds = new Float32Array(segments * 2);
  const lineEnds = new Float32Array(segments * 2);
  for (let s = 0; s < segments; s++) {
    const seed = random();
    for (let e = 0; e < 2; e++) {
      const node = links[s * 2 + e] ?? 0;
      linePositions.set(positions.subarray(node * 3, node * 3 + 3), (s * 2 + e) * 3);
      lineNormals.set(normals.subarray(node * 3, node * 3 + 3), (s * 2 + e) * 3);
      lineSeeds[s * 2 + e] = seed;
      lineEnds[s * 2 + e] = e;
    }
  }
  const networkGeometry = new BufferGeometry();
  networkGeometry.setAttribute("position", new BufferAttribute(linePositions, 3));
  networkGeometry.setAttribute("normal", new BufferAttribute(lineNormals, 3));
  networkGeometry.setAttribute("aSeed", new BufferAttribute(lineSeeds, 1));
  networkGeometry.setAttribute("aEnd", new BufferAttribute(lineEnds, 1));
  networkGeometry.boundingSphere = surfaceGeometry.boundingSphere?.clone() ?? null;
  const network = new LineSegments(
    networkGeometry,
    glowMaterial(networkVertex, networkFragment, { ...uniforms, ...opacity(1) }),
  );
  network.renderOrder = 3;

  // Depth-only copy of the body, drawn first: the background (streams, dust) disappears behind
  // the character instead of shining through it and flickering where it crosses. The entity's
  // own layers ignore depth, so the body stays a see-through hologram of itself.
  const occluder = new Mesh(surfaceGeometry, new MeshBasicMaterial({ colorWrite: false }));
  occluder.renderOrder = -1;
  for (const object of [surface, wire, particles, network]) object.material.depthTest = false;

  // The GPU deforms everything, so CPU bounds would be slightly off; never cull the entity.
  for (const object of [surface, wire, particles, network]) object.frustumCulled = false;

  const group = new Group();
  group.name = "holographic-entity";
  group.add(occluder, surface, wire, network, particles);

  return {
    group,
    uniforms,
    surface,
    particleSize,
    pixelRatio,
    depthCenter,
    counts: {
      triangles: (surfaceGeometry.index?.count ?? 0) / 3,
      particles: total,
      links: segments,
    },
    dispose() {
      for (const object of [surface, wire, particles, network]) {
        object.geometry.dispose();
        object.material.dispose();
      }
      occluder.material.dispose();
    },
  };
}
