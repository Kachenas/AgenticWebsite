/**
 * GLSL shared by every layer of the entity, so the surface, particles, network, and wireframe
 * deform identically: organic morphing, the cursor lift, the hover ripple, and the click pulse.
 * All positions are in the entity's local space.
 */

/** 3D simplex noise. Ian McEwan, Ashima Arts (MIT): github.com/ashima/webgl-noise */
export const NOISE = /* glsl */ `
vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 permute(vec4 x) { return mod289(((x * 34.0) + 10.0) * x); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod289(i);
  vec4 p = permute(permute(permute(
    i.z + vec4(0.0, i1.z, i2.z, 1.0)) +
    i.y + vec4(0.0, i1.y, i2.y, 1.0)) +
    i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  vec4 m = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 105.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}
`;

/** Uniforms (and small helpers) every entity shader declares. Keep in sync with `createEntityUniforms`. */
export const ENTITY_UNIFORMS = /* glsl */ `
uniform float uTime;
uniform float uMorph;
uniform vec4 uLift[3];      // xyz: local point; w: strength 0..1
uniform float uLiftRadius;
uniform float uLiftHeight;
uniform vec3 uCamLocal;     // camera position in the entity's local space
uniform vec4 uPulse;        // xyz: origin; w: age in seconds (< 0: none)
uniform float uPulseSpeed;
uniform float uPulseLife;
uniform float uBoost;       // brightness boost after a click
uniform float uGlitch;      // 0..1 while a glitch slice is active
uniform float uGlitchY;
uniform float uBottom;      // y where the form fades out
uniform vec3 uCyan;
uniform vec3 uBlue;
uniform vec3 uViolet;
uniform vec3 uMagenta;
uniform vec3 uWhite;

/** Fade out toward the cut at the bottom of the bust. */
float bottomFade(float y) {
  return smoothstep(uBottom, uBottom + 0.55, y);
}
`;

/**
 * displaceEntity: returns the deformed position and reports how much the cursor (influence),
 * the hover ripple, and the click pulse affect this point, for lighting it up.
 */
export const DISPLACE = /* glsl */ `
${NOISE}
vec3 displaceEntity(vec3 p, vec3 n, float seed, out float influence, out float ripple, out float pulse) {
  // Organic morphing: two octaves of slowly flowing noise plus a slow breath.
  float n1 = snoise(p * 1.35 + vec3(0.0, uTime * 0.11, uTime * 0.05));
  float n2 = snoise(p * 3.2 - vec3(uTime * 0.07, 0.0, uTime * 0.09));
  float breath = sin(uTime * 0.55) * 0.5 + 0.5;
  float morph = uMorph * (n1 * 0.72 + n2 * 0.28) + breath * uMorph * 0.45;

  // Localized lift: Gaussian falloff around each lift point, pushed toward the viewer.
  vec3 toCam = normalize(uCamLocal - p);
  vec3 liftDir = normalize(n * 0.6 + toCam * 0.4);
  float r2 = uLiftRadius * uLiftRadius;
  influence = 0.0;
  for (int i = 0; i < 3; i++) {
    vec3 d = p - uLift[i].xyz;
    influence += uLift[i].w * exp(-dot(d, d) / r2);
  }
  influence = min(influence, 1.25);

  // A soft energy ripple spreading around the live cursor point.
  float d0 = distance(p, uLift[0].xyz);
  ripple = uLift[0].w * sin(d0 * 34.0 - uTime * 6.0) * exp(-d0 * d0 / (r2 * 5.0));

  // Click pulse: a ring travelling outward over the surface from the clicked point.
  pulse = 0.0;
  if (uPulse.w >= 0.0) {
    float front = uPulse.w * uPulseSpeed;
    float dp = distance(p, uPulse.xyz) - front;
    pulse = exp(-dp * dp / 0.0035) * (1.0 - smoothstep(0.0, uPulseLife, uPulse.w));
  }

  return p
    + n * (morph + ripple * 0.006 + pulse * 0.045)
    + liftDir * (uLiftHeight * influence);
}

/** Entity palette: blue at the base, cyan toward the head, violet bands, rare magenta. */
vec3 entityColor(float seed, float y) {
  vec3 c = mix(uBlue, uCyan, smoothstep(-0.9, 0.85, y));
  c = mix(c, uViolet, smoothstep(0.62, 0.9, fract(seed * 7.31 + y * 0.35)) * 0.7);
  c = mix(c, uMagenta, step(0.985, seed) * 0.85);
  return c;
}
`;
