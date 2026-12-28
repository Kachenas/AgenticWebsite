<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef } from "vue";

import { pickQuality, type QualityTier } from "../../hero/config.js";
import type { HeroScene, HeroStats } from "../../hero/scene.js";
import { prefersReducedMotion, webglAvailable } from "../../office3d/webgl.js";

/**
 * Hosts the holographic entity. three.js loads with a dynamic import, so the dashboard never
 * pays for it; without WebGL the hero keeps its static backdrop and the copy still works.
 */
const props = defineProps<{
  showPerf?: boolean;
  tier?: QualityTier | undefined;
  /** Keep the chosen tier even when frames are slow (`?fixed`, for comparing quality). */
  fixed?: boolean;
}>();
const emit = defineEmits<{ state: [state: "loading" | "ready" | "failed"] }>();

const canvas = ref<HTMLCanvasElement | null>(null);
const state = ref<"loading" | "ready" | "failed">("loading");
const stats = ref<HeroStats | null>(null);
const scene = shallowRef<HeroScene | null>(null);
let unmounted = false;

function setState(next: "loading" | "ready" | "failed") {
  state.value = next;
  emit("state", next);
}

onMounted(async () => {
  emit("state", "loading");
  if (!canvas.value || !webglAvailable()) {
    setState("failed");
    return;
  }
  try {
    const nav = navigator as Navigator & { deviceMemory?: number };
    const tier =
      props.tier ??
      pickQuality({
        width: window.innerWidth,
        devicePixelRatio: window.devicePixelRatio || 1,
        cores: nav.hardwareConcurrency,
        ...(nav.deviceMemory === undefined ? {} : { memoryGb: nav.deviceMemory }),
        coarsePointer: matchMedia("(pointer: coarse)").matches,
      });
    const { HeroScene } = await import("../../hero/scene.js");
    if (unmounted) return;
    const created = new HeroScene({
      canvas: canvas.value,
      tier,
      reducedMotion: prefersReducedMotion(),
      adaptive: !props.fixed,
      onStats: (s) => {
        if (props.showPerf) stats.value = s;
      },
      onFailure: () => {
        setState("failed");
      },
    });
    scene.value = created;
    created.start();
    setState("ready");
  } catch {
    setState("failed");
  }
});

onUnmounted(() => {
  unmounted = true;
  scene.value?.dispose();
  scene.value = null;
});
</script>

<template>
  <div class="holo-stage" :data-state="state" data-testid="hero-stage">
    <canvas ref="canvas" class="holo-canvas" aria-hidden="true" />
    <dl v-if="showPerf && stats" class="holo-perf" data-testid="hero-perf">
      <dt>fps</dt>
      <dd>{{ stats.fps }}</dd>
      <dt>tier</dt>
      <dd>{{ stats.tier }}</dd>
      <dt>bloom</dt>
      <dd>{{ stats.bloom ? "on" : "off" }}</dd>
      <dt>pixel ratio</dt>
      <dd>{{ stats.pixelRatio }}</dd>
      <dt>particles</dt>
      <dd>{{ stats.particles.toLocaleString() }}</dd>
      <dt>links</dt>
      <dd>{{ stats.links.toLocaleString() }}</dd>
      <dt>triangles</dt>
      <dd>{{ stats.triangles.toLocaleString() }}</dd>
    </dl>
  </div>
</template>
