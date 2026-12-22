import type { AnimationClip, Object3D } from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";

import { buildAvatarClips, buildAvatarRig } from "./avatar.js";
import { buildOfficeEnvironment } from "./environment.js";

/**
 * Asset pipeline (build time only; never imported by the app). Produces the committed
 * `assets/office.glb` and `assets/avatar.glb` from the code in `environment.ts` and
 * `avatar.ts`. Regenerate with `pnpm --filter @atlas/office assets:build`; a unit test fails
 * when the committed files are out of date.
 */

async function toGlb(root: Object3D, animations: AnimationClip[] = []): Promise<Uint8Array> {
  const result = await new GLTFExporter().parseAsync(root, {
    binary: true,
    animations,
    onlyVisible: false,
  });
  if (!(result instanceof ArrayBuffer)) throw new Error("GLTFExporter did not return a GLB");
  return new Uint8Array(result);
}

export const buildOfficeGlb = (): Promise<Uint8Array> => toGlb(buildOfficeEnvironment());
export const buildAvatarGlb = (): Promise<Uint8Array> =>
  toGlb(buildAvatarRig(), buildAvatarClips());
