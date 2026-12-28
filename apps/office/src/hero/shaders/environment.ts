/** Shaders for the surrounding space: data streams, floating dust and links, the floor ring. */

const OUTPUT = /* glsl */ `
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
`;

const ENV_UNIFORMS = /* glsl */ `
uniform float uTime;
uniform float uPixelRatio;
uniform vec3 uCyan;
uniform vec3 uBlue;
uniform vec3 uViolet;
uniform vec3 uWhite;
`;

/**
 * Vertical streams of tiny data fragments. Each particle belongs to a column (x, z, speed,
 * phase in aColumn) and sits at aIndex behind the column's falling head.
 */
export const streamVertex = /* glsl */ `
${ENV_UNIFORMS}
uniform float uSpan;
uniform float uTop;
uniform float uSpacing;
uniform float uLength;
uniform float uTextSide;   // world x left of which streams dim (behind the copy)
attribute vec4 aColumn;    // x, z, speed, phase
attribute float aIndex;
attribute float aSeed;
varying float vAlpha;
varying float vHead;
varying float vSeed;
varying float vSize;
varying vec3 vColor;
void main() {
  float fall = mod(aColumn.w + uTime * aColumn.z, uSpan);
  float y = uTop - fall + aIndex * uSpacing;
  vec4 mv = modelViewMatrix * vec4(aColumn.x, y, aColumn.y, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = (7.0 + fract(aSeed * 3.7) * 3.0) * uPixelRatio * 6.0 / -mv.z;
  vSize = gl_PointSize;
  float trail = 1.0 - aIndex / uLength;
  // A slow, smooth shimmer. (Switching brightness on and off every few frames read as flicker,
  // worst where fragments passed behind the body.)
  float flicker = 0.78 + 0.22 * sin(uTime * (1.4 + fract(aSeed * 7.1) * 1.8) + aSeed * 40.0);
  float edge = smoothstep(uTop + 0.5, uTop - 1.2, y) * smoothstep(uTop - uSpan - 0.5, uTop - uSpan + 2.0, y);
  float side = mix(0.35, 1.0, smoothstep(uTextSide - 1.0, uTextSide + 1.5, aColumn.x));
  vHead = step(aIndex, 0.5);
  vAlpha = trail * trail * flicker * edge * side * (0.16 + vHead * 0.3);
  vSeed = aSeed;
  vColor = mix(uBlue, uCyan, fract(aSeed * 5.1));
  vColor = mix(vColor, uViolet, step(0.86, fract(aSeed * 2.9)) * 0.8);
}
`;

export const streamFragment = /* glsl */ `
${ENV_UNIFORMS}
varying float vAlpha;
varying float vHead;
varying float vSeed;
varying float vSize;
varying vec3 vColor;
void main() {
  // A tiny glyph: a narrow bar broken into two or three segments, with edges softened over one
  // pixel so falling fragments glide instead of crawling across the pixel grid.
  vec2 c = gl_PointCoord;
  float aa = 1.0 / max(vSize, 1.0);
  float bar = smoothstep(0.17 + aa, 0.17 - aa, abs(c.x - 0.5))
    * smoothstep(0.42 + aa, 0.42 - aa, abs(c.y - 0.5));
  float f = fract(c.y * 2.7 + vSeed * 13.0);
  float cut = smoothstep(0.22 - aa * 2.7, 0.22 + aa * 2.7, f);
  float shape = bar * cut;
  if (shape < 0.01) discard;
  vec3 color = mix(vColor, uWhite, vHead * 0.7);
  float alpha = vAlpha * shape;
  gl_FragColor = vec4(color * alpha, alpha);
  ${OUTPUT}
}
`;

/** Shared slow drift for dust points and the links between them. */
const DRIFT = /* glsl */ `
vec3 drift(vec3 p, float seed) {
  return p + vec3(
    sin(uTime * 0.07 + seed * 31.0) * 0.18,
    sin(uTime * 0.05 + seed * 17.0) * 0.22,
    cos(uTime * 0.06 + seed * 23.0) * 0.12);
}
`;

export const dustVertex = /* glsl */ `
${ENV_UNIFORMS}
${DRIFT}
attribute float aSeed;
varying float vAlpha;
varying vec3 vColor;
void main() {
  vec4 mv = modelViewMatrix * vec4(drift(position, aSeed), 1.0);
  gl_Position = projectionMatrix * mv;
  float near = smoothstep(12.0, 3.0, -mv.z);
  gl_PointSize = (2.0 + fract(aSeed * 7.0) * 4.0) * uPixelRatio * 3.0 / -mv.z;
  vAlpha = (0.12 + 0.35 * near) * (0.55 + 0.45 * sin(uTime * (0.4 + aSeed) + aSeed * 50.0));
  vColor = mix(uBlue, uCyan, fract(aSeed * 3.3));
  vColor = mix(vColor, uViolet, step(0.8, fract(aSeed * 1.7)) * 0.7);
}
`;

export const dustFragment = /* glsl */ `
${ENV_UNIFORMS}
varying float vAlpha;
varying vec3 vColor;
void main() {
  float d = length(gl_PointCoord - 0.5);
  if (d > 0.5) discard;
  float a = smoothstep(0.5, 0.0, d) * vAlpha;
  gl_FragColor = vec4(vColor * a, a);
  ${OUTPUT}
}
`;

export const linkVertex = /* glsl */ `
${ENV_UNIFORMS}
${DRIFT}
attribute float aSeed;
varying float vAlpha;
void main() {
  vec4 mv = modelViewMatrix * vec4(drift(position, aSeed), 1.0);
  gl_Position = projectionMatrix * mv;
  vAlpha = 0.032 * smoothstep(12.0, 4.0, -mv.z);
}
`;

export const linkFragment = /* glsl */ `
${ENV_UNIFORMS}
varying float vAlpha;
void main() {
  gl_FragColor = vec4(uBlue * vAlpha, vAlpha);
  ${OUTPUT}
}
`;

/** Holographic floor ring under the bust: concentric rings, radial ticks, a travelling wave. */
export const floorVertex = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const floorFragment = /* glsl */ `
${ENV_UNIFORMS}
uniform float uPulse;   // 0..1 brightness from the entity's click pulse
varying vec2 vUv;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  if (r > 1.0) discard;
  float a = atan(p.y, p.x);
  float rings = smoothstep(0.43, 0.49, abs(fract(r * 9.0) - 0.5));
  float ticks = step(0.985, fract(a / 6.28318 * 96.0 + uTime * 0.01)) * step(0.82, r) * step(r, 0.9);
  float wave = exp(-pow(r - fract(uTime * 0.12), 2.0) / 0.002);
  float fade = smoothstep(1.0, 0.25, r) * smoothstep(0.0, 0.2, r);
  float alpha = (rings * 0.08 + ticks * 0.3 + wave * 0.14 + uPulse * 0.15 * rings) * fade;
  vec3 color = mix(uBlue, uCyan, wave + ticks);
  gl_FragColor = vec4(color * alpha, alpha);
  ${OUTPUT}
}
`;

/**
 * Final restrained finish, in display (sRGB) space after the output pass: slight chromatic split toward the edges, fine
 * scanlines, film grain, a horizontal scan band, and a vignette.
 */
export const finishShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uResolution: { value: [1, 1] },
    uScanY: { value: -1 },
    uGrain: { value: 0.02 },
  },
  vertexShader: /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`,
  fragmentShader: /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uTime;
uniform vec2 uResolution;
uniform float uScanY;
uniform float uGrain;
varying vec2 vUv;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec2 fromCenter = vUv - 0.5;
  float split = 0.0016 * dot(fromCenter, fromCenter) * 4.0;
  vec4 base = texture2D(tDiffuse, vUv);
  float r = texture2D(tDiffuse, vUv + fromCenter * split * 4.0).r;
  float b = texture2D(tDiffuse, vUv - fromCenter * split * 4.0).b;
  vec3 color = vec3(r, base.g, b);
  float lines = 0.965 + 0.035 * sin(vUv.y * uResolution.y * 1.6);
  float band = exp(-pow(vUv.y - uScanY, 2.0) / 0.0009) * 0.035;
  float grain = (hash(vUv * uResolution + fract(uTime) * 100.0) - 0.5) * uGrain;
  float vignette = smoothstep(1.05, 0.35, length(fromCenter * vec2(1.2, 1.0)));
  color = color * lines * mix(0.72, 1.0, vignette) + band * vec3(0.3, 0.7, 1.0) + grain;
  gl_FragColor = vec4(color, base.a);
}
`,
};
