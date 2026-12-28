import {
  HalfFloatType,
  Vector2,
  WebGLRenderTarget,
  type Camera,
  type Scene,
  type WebGLRenderer,
} from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";

import { finishShader } from "./shaders/environment.js";

/**
 * Restrained post-processing: a tight bloom (luminous, never washed out), colour-space output,
 * then the finish pass in display space (chromatic edge split, scanlines, grain, scan band,
 * vignette).
 */
export interface PostProcessing {
  render(): void;
  setSize(width: number, height: number, pixelRatio: number): void;
  setTime(seconds: number, scanY: number): void;
  dispose(): void;
}

/** Only the brightest nodes, edges, and pulses bloom; the body keeps its geometric detail. */
export const BLOOM = { strength: 0.7, radius: 0.1, threshold: 0.42, smoothWidth: 0.3 } as const;

export function createPostProcessing(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
): PostProcessing {
  // Multisampled target: the canvas's own antialiasing does not apply inside the composer, and
  // unsmoothed lines and points flicker as the surface moves.
  const target = new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(
    new Vector2(256, 256),
    BLOOM.strength,
    BLOOM.radius,
    BLOOM.threshold,
  );
  // Weight the five blur levels toward the tight ones: nodes and edges glow, but the widest
  // levels (which would haze the whole near-black background) contribute almost nothing.
  const factors = bloom.compositeMaterial.uniforms["bloomFactors"];
  if (factors) factors.value = [1.0, 0.75, 0.35, 0.06, 0.0];
  // A soft threshold: with three's default (0.01 wide), twinkling particles near the threshold
  // switch their glow fully on and off from frame to frame, which reads as flicker.
  const highPass = bloom.highPassUniforms as Record<string, { value: unknown } | undefined>;
  const smoothWidth = highPass["smoothWidth"];
  if (smoothWidth) smoothWidth.value = BLOOM.smoothWidth;
  composer.addPass(bloom);
  // Output (linear -> sRGB) before the finish: grain, scanlines, and the scan band are applied
  // in display space. Added in linear space, even faint grain lifts near-black visibly.
  composer.addPass(new OutputPass());
  const finish = new ShaderPass(finishShader);
  composer.addPass(finish);

  const uniforms = finish.uniforms as {
    uTime: { value: number };
    uResolution: { value: [number, number] };
    uScanY: { value: number };
  };

  return {
    render() {
      composer.render();
    },
    setSize(width, height, pixelRatio) {
      composer.setPixelRatio(pixelRatio);
      composer.setSize(width, height);
      uniforms.uResolution.value = [width * pixelRatio, height * pixelRatio];
    },
    setTime(seconds, scanY) {
      uniforms.uTime.value = seconds;
      uniforms.uScanY.value = scanY;
    },
    dispose() {
      bloom.dispose();
      finish.dispose();
      composer.dispose();
    },
  };
}
