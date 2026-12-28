/**
 * Tunables for the hero entity. Quality tiers trade particle counts and post-processing for
 * frame rate; the scene can also step down a tier at runtime when frames are slow.
 */

export type QualityTier = "high" | "medium" | "low";

export interface QualitySettings {
  tier: QualityTier;
  /** Grid cell of the surface mesh (smaller is finer). */
  hullCell: number;
  /** Grid cell of the wireframe overlay mesh (coarser, so it reads as geometry). */
  wireCell: number;
  /** Small particles spread over the surface. */
  surfaceParticles: number;
  /** Larger luminous nodes that carry the neural network. */
  nodes: number;
  /** Most connections drawn from each node. */
  linksPerNode: number;
  /** Longest connection, in world units. */
  linkRadius: number;
  streamColumns: number;
  streamLength: number;
  dust: number;
  bloom: boolean;
  maxPixelRatio: number;
}

export const QUALITY: Record<QualityTier, QualitySettings> = {
  high: {
    tier: "high",
    hullCell: 0.028,
    wireCell: 0.075,
    surfaceParticles: 16_000,
    nodes: 1_500,
    linksPerNode: 3,
    linkRadius: 0.16,
    streamColumns: 70,
    streamLength: 16,
    dust: 650,
    bloom: true,
    maxPixelRatio: 2,
  },
  medium: {
    tier: "medium",
    hullCell: 0.034,
    wireCell: 0.08,
    surfaceParticles: 9_000,
    nodes: 950,
    linksPerNode: 3,
    linkRadius: 0.17,
    streamColumns: 46,
    streamLength: 14,
    dust: 420,
    bloom: true,
    maxPixelRatio: 1.5,
  },
  low: {
    tier: "low",
    hullCell: 0.045,
    wireCell: 0.09,
    surfaceParticles: 4_500,
    nodes: 480,
    linksPerNode: 2,
    linkRadius: 0.19,
    streamColumns: 26,
    streamLength: 12,
    dust: 220,
    bloom: false,
    maxPixelRatio: 1.25,
  },
};

export interface DeviceHints {
  /** CSS pixels. */
  width: number;
  devicePixelRatio: number;
  /** `navigator.hardwareConcurrency`, when known. */
  cores?: number;
  /** `navigator.deviceMemory` in GB, when known (Chromium only). */
  memoryGb?: number;
  /** Touch-first device (no fine pointer). */
  coarsePointer: boolean;
}

/** Choose a starting tier from what the device tells us; runtime frame timing can lower it. */
export function pickQuality(hints: DeviceHints): QualityTier {
  if (hints.coarsePointer || hints.width < 760) return "low";
  if ((hints.cores !== undefined && hints.cores <= 4) || (hints.memoryGb ?? 8) <= 4)
    return "medium";
  // Very high pixel counts cost fill rate; start at medium and let the user's GPU earn "high".
  if (hints.width * hints.devicePixelRatio > 4_200) return "medium";
  return "high";
}

export function lowerTier(tier: QualityTier): QualityTier {
  return tier === "high" ? "medium" : "low";
}

/** Interaction and animation constants shared by the CPU model and the shaders. */
export const INTERACTION = {
  /** Gaussian radius of the cursor lift, in world units. */
  radius: 0.2,
  /** Height of the lift toward the viewer at the cursor, in world units. */
  lift: 0.2,
  /** How fast the lift point follows the cursor (per second; higher is snappier). */
  follow: 11,
  /** Rise and settle rates of the lift strength (per second). Settling is slower: elastic. */
  rise: 7,
  settle: 2.4,
  /** Trail points left behind a moving cursor, so the membrane ripples in its wake. */
  trailEveryMs: 90,
  trailDecay: 3.2,
  /** Click pulse: ring speed (world units per second) and lifetime (seconds). */
  pulseSpeed: 1.25,
  pulseLife: 1.9,
  /** Cursor near (not on) the body still attracts it, within this distance of the surface. */
  proximity: 0.32,
} as const;

export const ANIMATION = {
  /** Organic morph amplitude along the normal, in world units. */
  morph: 0.032,
  /** Idle sway of the body (radians) and its period (seconds). */
  sway: 0.32,
  swayPeriod: 26,
  /** Seconds between holographic glitches (randomized around this). */
  glitchEvery: 5.5,
  /** Seconds between the vertical scan sweeps. */
  scanEvery: 6.5,
  /** Time scale when the user prefers reduced motion. */
  reducedMotionScale: 0.25,
} as const;

/** Colours (sRGB hex): cyan, electric blue, violet, and a rare magenta accent. */
export const PALETTE = {
  background: 0x03050b,
  cyan: 0x52e0ff,
  blue: 0x3d6bff,
  violet: 0x8a5cff,
  magenta: 0xff4fd8,
  white: 0xe8f6ff,
} as const;
