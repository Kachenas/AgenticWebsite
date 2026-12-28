import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  LineSegments,
  Mesh,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  type IUniform,
} from "three";

import { seededRandom } from "./character.js";
import { PALETTE, type QualitySettings } from "./config.js";
import { buildLinks } from "./network.js";
import {
  dustFragment,
  dustVertex,
  floorFragment,
  floorVertex,
  linkFragment,
  linkVertex,
  streamFragment,
  streamVertex,
} from "./shaders/environment.js";

/**
 * The space around the entity: sparse vertical data streams far behind it, floating dust with
 * faint links in several depth layers, and a holographic floor ring under the bust. Subtle by
 * design: it adds depth while leaving negative space for the copy.
 */
export interface Environment {
  group: Group;
  /** Floor ring sits under the entity and moves with it (not with its sway). */
  floor: Mesh;
  uniforms: {
    uTime: IUniform<number>;
    uPixelRatio: IUniform<number>;
    uTextSide: IUniform<number>;
    uFloorPulse: IUniform<number>;
  };
  dispose(): void;
}

function glow(
  vertexShader: string,
  fragmentShader: string,
  uniforms: Record<string, IUniform>,
): ShaderMaterial {
  const material = new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
  });
  material.premultipliedAlpha = true;
  return material;
}

export function createEnvironment(quality: QualitySettings): Environment {
  const random = seededRandom(0xa71a5);
  const shared = {
    uTime: { value: 0 },
    uPixelRatio: { value: 1 },
    uCyan: { value: new Color(PALETTE.cyan) },
    uBlue: { value: new Color(PALETTE.blue) },
    uViolet: { value: new Color(PALETTE.violet) },
    uWhite: { value: new Color(PALETTE.white) },
  };
  const uTextSide = { value: -2 };
  const uFloorPulse = { value: 0 };

  // Data streams: columns far behind the entity, each a short falling trail of fragments.
  const columns = quality.streamColumns;
  const length = quality.streamLength;
  const count = columns * length;
  const columnData = new Float32Array(count * 4);
  const index = new Float32Array(count);
  const streamSeeds = new Float32Array(count);
  const streamPositions = new Float32Array(count * 3); // unused by the shader; required by three
  for (let c = 0; c < columns; c++) {
    const x = (random() * 2 - 1) * 8.5;
    const z = -3.5 - random() * 7;
    const speed = 0.35 + random() * 0.9;
    const phase = random() * 12;
    for (let i = 0; i < length; i++) {
      const k = c * length + i;
      columnData.set([x, z, speed, phase], k * 4);
      index[k] = i;
      streamSeeds[k] = random();
    }
  }
  const streamGeometry = new BufferGeometry();
  streamGeometry.setAttribute("position", new BufferAttribute(streamPositions, 3));
  streamGeometry.setAttribute("aColumn", new BufferAttribute(columnData, 4));
  streamGeometry.setAttribute("aIndex", new BufferAttribute(index, 1));
  streamGeometry.setAttribute("aSeed", new BufferAttribute(streamSeeds, 1));
  const streams = new Points(
    streamGeometry,
    glow(streamVertex, streamFragment, {
      ...shared,
      uSpan: { value: 12 },
      uTop: { value: 5 },
      uSpacing: { value: 0.17 },
      uLength: { value: length },
      uTextSide,
    }),
  );

  // Floating dust in depth layers, kept clear of the entity itself.
  const dustPositions = new Float32Array(quality.dust * 3);
  const dustSeeds = new Float32Array(quality.dust);
  for (let i = 0; i < quality.dust; i++) {
    let x: number;
    let y: number;
    let z: number;
    do {
      x = (random() * 2 - 1) * 8;
      y = (random() * 2 - 1) * 4.6;
      z = 2.2 - random() * 11;
    } while (Math.hypot(x, z) < 1.3 && Math.abs(y) < 1.4);
    dustPositions.set([x, y, z], i * 3);
    dustSeeds[i] = random();
  }
  const dustGeometry = new BufferGeometry();
  dustGeometry.setAttribute("position", new BufferAttribute(dustPositions, 3));
  dustGeometry.setAttribute("aSeed", new BufferAttribute(dustSeeds, 1));
  const dust = new Points(dustGeometry, glow(dustVertex, dustFragment, shared));

  // Sparse links between a few dust points (they drift with the same function).
  const linkNodes = Math.min(140, quality.dust);
  const links = buildLinks(dustPositions.subarray(0, linkNodes * 3), 1.3, 2);
  const linkPositions = new Float32Array(links.length * 3);
  const linkSeeds = new Float32Array(links.length);
  links.forEach((node, k) => {
    linkPositions.set(dustPositions.subarray(node * 3, node * 3 + 3), k * 3);
    linkSeeds[k] = dustSeeds[node] ?? 0;
  });
  const linkGeometry = new BufferGeometry();
  linkGeometry.setAttribute("position", new BufferAttribute(linkPositions, 3));
  linkGeometry.setAttribute("aSeed", new BufferAttribute(linkSeeds, 1));
  const constellation = new LineSegments(linkGeometry, glow(linkVertex, linkFragment, shared));

  // Holographic floor ring under the bust.
  const floor = new Mesh(
    new PlaneGeometry(2.7, 2.7),
    glow(floorVertex, floorFragment, { ...shared, uPulse: uFloorPulse }),
  );
  floor.material.side = DoubleSide;
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.24;
  floor.renderOrder = 0;

  for (const object of [streams, dust, constellation]) object.frustumCulled = false;
  const group = new Group();
  group.name = "matrix-environment";
  group.add(streams, dust, constellation);

  return {
    group,
    floor,
    uniforms: { uTime: shared.uTime, uPixelRatio: shared.uPixelRatio, uTextSide, uFloorPulse },
    dispose() {
      for (const object of [streams, dust, constellation, floor]) {
        object.geometry.dispose();
        object.material.dispose();
      }
    },
  };
}
