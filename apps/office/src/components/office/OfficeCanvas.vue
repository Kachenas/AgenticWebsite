<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef, watch } from "vue";

import type { RoomId } from "../../office3d/layout.js";
import type { OfficePerf } from "../../office3d/perf.js";
import type { OfficeScene as Scene } from "../../office3d/scene.js";
import type { SceneAgent, SceneRoom } from "../../office3d/view-model.js";
import { prefersDark } from "../../office3d/webgl.js";

/**
 * Hosts the Three.js office. three.js and the models load with a dynamic import after the
 * page is interactive, so the dashboard never waits for them; any failure is reported to the
 * parent, which falls back to the floor plan.
 */
const props = defineProps<{
  agents: SceneAgent[];
  rooms: SceneRoom[];
  selected: string | null;
  focus: RoomId | null;
  reducedMotion: boolean;
  showPerf: boolean;
}>();
const emit = defineEmits<{
  select: [key: string | null];
  focus: [room: RoomId];
  state: [state: "loading" | "ready" | "failed", message?: string];
}>();

const canvas = ref<HTMLCanvasElement | null>(null);
const overlay = ref<HTMLElement | null>(null);
const state = ref<"loading" | "ready" | "failed">("loading");
const scene = shallowRef<Scene | null>(null);
const perf = ref<OfficePerf | null>(null);
let perfTimer: ReturnType<typeof setInterval> | null = null;
let unmounted = false;

function fail(message: string) {
  state.value = "failed";
  emit("state", "failed", message);
}

onMounted(async () => {
  emit("state", "loading");
  if (!canvas.value || !overlay.value) return;
  try {
    const { OfficeScene } = await import("../../office3d/scene.js");
    const created = await OfficeScene.create({
      canvas: canvas.value,
      overlay: overlay.value,
      reducedMotion: props.reducedMotion,
      dark: prefersDark(),
      onSelect: (key) => {
        emit("select", key);
      },
      onFocusRoom: (room) => {
        emit("focus", room);
      },
      onFailure: fail,
    });
    if (unmounted) {
      created.dispose();
      return;
    }
    scene.value = created;
    created.setAgents(props.agents);
    created.setRooms(props.rooms);
    created.setSelected(props.selected);
    if (props.focus) created.focusRoom(props.focus);
    state.value = "ready";
    emit("state", "ready");
  } catch (e) {
    fail(e instanceof Error ? e.message : "The 3D office could not start.");
  }
});

onUnmounted(() => {
  unmounted = true;
  if (perfTimer) clearInterval(perfTimer);
  scene.value?.dispose();
});

watch(
  () => props.agents,
  (agents) => scene.value?.setAgents(agents),
);
watch(
  () => props.rooms,
  (rooms) => scene.value?.setRooms(rooms),
);
watch(
  () => props.selected,
  (key) => scene.value?.setSelected(key),
);
watch(
  () => props.focus,
  (room) => scene.value?.focusRoom(room),
);
watch(
  [() => props.showPerf, scene],
  ([show, current]) => {
    if (perfTimer) clearInterval(perfTimer);
    perfTimer = null;
    if (!show || !current) return;
    perf.value = current.perf();
    perfTimer = setInterval(() => {
      perf.value = current.perf();
    }, 1000);
  },
  { immediate: true },
);

const kb = (bytes: number) => `${String(Math.round(bytes / 1024))} KB`;
</script>

<template>
  <div class="office-stage" data-testid="office-stage" :data-state="state">
    <canvas
      ref="canvas"
      class="office-canvas"
      role="img"
      aria-label="3D office. Agent labels and the roster are keyboard accessible."
    />
    <div ref="overlay" class="office-overlay" />
    <p v-if="state === 'loading'" class="office-loading" role="status">Loading the 3D office…</p>
    <dl
      v-if="showPerf && perf"
      class="office-perf small"
      data-testid="office-perf"
      :data-fps="perf.fps"
      :data-frame-p95="perf.frameMsP95"
      :data-draw-calls="perf.drawCalls"
      :data-ready-ms="perf.readyMs"
    >
      <dt>Frame rate</dt>
      <dd>
        {{
          perf.continuous
            ? `${perf.fps} fps · p95 ${perf.frameMsP95} ms`
            : "on demand (reduced motion)"
        }}
      </dd>
      <dt>Draw calls</dt>
      <dd>{{ perf.drawCalls }} · {{ perf.triangles.toLocaleString() }} triangles</dd>
      <dt>Ready in</dt>
      <dd>{{ perf.readyMs }} ms · pixel ratio {{ perf.pixelRatio }}</dd>
      <dt>Assets</dt>
      <dd>
        <span v-for="a in perf.assets" :key="a.name" class="perf-asset"
          >{{ a.name }} {{ kb(a.bytes) }} ({{ a.fetchMs }} + {{ a.parseMs }} ms)</span
        >
      </dd>
      <dt>Instanced</dt>
      <dd>{{ perf.instancedGroups }} furniture groups</dd>
    </dl>
  </div>
</template>
