import { DISPLACE, ENTITY_UNIFORMS } from "./common.js";

/**
 * Shaders for the entity's layers. Every fragment shader ends with the tone-mapping and
 * colour-space chunks, so output is correct whether drawn to the screen or into the
 * post-processing chain (where conversion happens once, in the output pass).
 */

const OUTPUT = /* glsl */ `
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
`;

// ---------------------------------------------------------------- holographic surface

export const hologramVertex = /* glsl */ `
${ENTITY_UNIFORMS}
${DISPLACE}
varying vec3 vNormalV;
varying vec3 vViewDir;
varying float vY;
varying float vInfluence;
varying float vPulse;
varying float vRipple;
void main() {
  float influence; float ripple; float pulse;
  vec3 p = displaceEntity(position, normal, 0.5, influence, ripple, pulse);
  // Holographic glitch: a thin horizontal slice briefly slips sideways.
  float slice = 1.0 - smoothstep(0.0, 0.035, abs(position.y - uGlitchY));
  p.x += slice * uGlitch * 0.05;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  vNormalV = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  vY = position.y;
  vInfluence = influence;
  vPulse = pulse;
  vRipple = ripple;
}
`;

export const hologramFragment = /* glsl */ `
${ENTITY_UNIFORMS}
uniform float uOpacity;
uniform float uScanY;
varying vec3 vNormalV;
varying vec3 vViewDir;
varying float vY;
varying float vInfluence;
varying float vPulse;
varying float vRipple;
void main() {
  float facing = abs(dot(normalize(vNormalV), normalize(vViewDir)));
  float fresnel = pow(1.0 - facing, 2.6);
  // Fine horizontal scanlines drifting upward, and a brighter sweep passing over the body.
  float lines = smoothstep(0.55, 1.0, sin(vY * 260.0 - uTime * 2.2) * 0.5 + 0.5);
  float sweep = exp(-pow(vY - uScanY, 2.0) / 0.0025);
  vec3 edge = mix(uCyan, uViolet, smoothstep(0.55, 1.0, fresnel) * 0.55);
  vec3 color = mix(uBlue * 0.55, edge, fresnel);
  float alpha = 0.035 + fresnel * 0.5 + lines * 0.035 + sweep * 0.16;
  // The cursor lights the lifted region; the pulse and ripple add energy rings.
  float energy = vInfluence * 0.45 + vPulse * 0.7 + max(vRipple, 0.0) * 0.2;
  color += uCyan * energy + uWhite * vPulse * 0.25;
  alpha += energy * 0.55;
  alpha *= bottomFade(vY) * uOpacity * (1.0 + uBoost * 0.6);
  gl_FragColor = vec4(color * alpha, alpha);
  ${OUTPUT}
}
`;

/** Wireframe overlay: same deformation, thin and faint, brighter at the edges and the cursor. */
export const wireFragment = /* glsl */ `
${ENTITY_UNIFORMS}
uniform float uOpacity;
varying vec3 vNormalV;
varying vec3 vViewDir;
varying float vY;
varying float vInfluence;
varying float vPulse;
void main() {
  float facing = abs(dot(normalize(vNormalV), normalize(vViewDir)));
  float fresnel = pow(1.0 - facing, 1.6);
  vec3 color = mix(uBlue, uCyan, fresnel);
  // Under the cursor, 1px lines brighten only a little: bright thin lines shimmer as they
  // move (aliasing). The lifted region's glow comes from the soft particles and surface.
  float alpha = (0.05 + fresnel * 0.12 + min(vInfluence, 1.0) * 0.1 + vPulse * 0.5);
  alpha *= bottomFade(vY) * uOpacity * (1.0 + uBoost * 0.5);
  gl_FragColor = vec4(color * alpha, alpha);
  ${OUTPUT}
}
`;

// ---------------------------------------------------------------- particles and nodes

export const particleVertex = /* glsl */ `
${ENTITY_UNIFORMS}
${DISPLACE}
attribute float aSeed;
attribute float aScale;
uniform float uSize;
uniform float uPixelRatio;
uniform float uDepthCenter;
varying vec3 vColor;
varying float vAlpha;
varying float vCore;
void main() {
  float influence; float ripple; float pulse;
  vec3 p = displaceEntity(position, normal, aSeed, influence, ripple, pulse);
  // Each particle also drifts a little on its own, and particles under the cursor spread out.
  p += normal * sin(uTime * (0.7 + aSeed * 1.6) + aSeed * 40.0) * 0.005;
  p += normal * influence * 0.06 * fract(aSeed * 13.7);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;

  float twinkle = 0.6 + 0.4 * sin(uTime * (1.1 + aSeed * 2.3) + aSeed * 91.0);
  float grow = 1.0 + influence * 0.55 + pulse * 1.6 + uBoost * 0.3;
  float size = uSize * aScale * uPixelRatio * grow / -mv.z;
  // Sprites under ~2px cover one pixel or four depending on sub-pixel position, so they pop as
  // they drift. Keep a 2px minimum and dim smaller ones instead (same total light).
  float minSize = 2.0 * uPixelRatio;
  gl_PointSize = max(size, minSize);
  float coverage = clamp((size * size) / (minSize * minSize), 0.0, 1.0);

  // Depth-based fading: the far side of the body recedes.
  float depth = smoothstep(uDepthCenter + 0.55, uDepthCenter - 0.35, -mv.z);
  // Lifted particles shift toward a hot cyan-white, so the raised region reads at a glance.
  vColor = mix(entityColor(aSeed, position.y), mix(uCyan, uWhite, 0.35), min(influence, 1.0) * 0.5);
  vAlpha = twinkle * mix(0.28, 1.0, depth) * bottomFade(position.y)
    * (1.0 + influence * 0.75 + pulse * 2.2 + uBoost * 0.8) * coverage;
  vCore = smoothstep(1.4, 2.6, aScale) + pulse;
}
`;

export const particleFragment = /* glsl */ `
${ENTITY_UNIFORMS}
varying vec3 vColor;
varying float vAlpha;
varying float vCore;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float halo = smoothstep(0.5, 0.0, d);
  float core = smoothstep(0.16, 0.0, d);
  vec3 color = vColor * halo + uWhite * core * (0.35 + vCore * 0.6);
  float alpha = halo * vAlpha;
  gl_FragColor = vec4(color * alpha, alpha);
  ${OUTPUT}
}
`;

// ---------------------------------------------------------------- neural network

export const networkVertex = /* glsl */ `
${ENTITY_UNIFORMS}
${DISPLACE}
attribute float aSeed;
attribute float aEnd;
varying float vY;
varying float vEnd;
varying float vSeed;
varying float vInfluence;
varying float vPulse;
void main() {
  float influence; float ripple; float pulse;
  vec3 p = displaceEntity(position, normal, aSeed, influence, ripple, pulse);
  p += normal * influence * 0.02;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  vY = position.y;
  vEnd = aEnd;
  vSeed = aSeed;
  vInfluence = influence;
  vPulse = pulse;
}
`;

export const networkFragment = /* glsl */ `
${ENTITY_UNIFORMS}
uniform float uOpacity;
varying float vY;
varying float vEnd;
varying float vSeed;
varying float vInfluence;
varying float vPulse;
void main() {
  // Energy flowing along each connection: a bright packet travelling from one node to the other.
  float head = fract(uTime * (0.22 + vSeed * 0.35) + vSeed * 17.0);
  float packet = exp(-pow(vEnd - head, 2.0) / 0.006) * step(0.55, fract(vSeed * 5.3));
  vec3 color = mix(uBlue, uCyan, 0.35 + packet * 0.65 + vInfluence * 0.4);
  float alpha = 0.07 + packet * 0.45 + min(vInfluence, 1.0) * 0.14 + vPulse * 0.8;
  alpha *= bottomFade(vY) * uOpacity * (1.0 + uBoost * 0.7);
  gl_FragColor = vec4(color * alpha, alpha);
  ${OUTPUT}
}
`;
