<script setup lang="ts">
import type { AgentRun, Task } from "@atlas/contracts";
import { computed, onUnmounted, ref, watch } from "vue";

import { api } from "../api/endpoints.js";
import AgentProfile from "../components/office/AgentProfile.vue";
import FloorPlan from "../components/office/FloorPlan.vue";
import OfficeCanvas from "../components/office/OfficeCanvas.vue";
import StatusBadge from "../components/StatusBadge.vue";
import { ROOMS, type RoomId } from "../office3d/layout.js";
import { derivePresence, nextExpiry, taskIdsToLoad } from "../office3d/presence.js";
import { roomSummaries, toSceneAgent, type SceneAgent } from "../office3d/view-model.js";
import { prefersReducedMotion, webglAvailable } from "../office3d/webgl.js";
import { connection } from "../realtime/socket.js";
import { useLive } from "../state/useLive.js";

/**
 * The virtual office (Phase 8). Agents, runs, tasks, and approvals are loaded from the API and
 * re-fetched on every realtime event, exactly like the rest of the dashboard; the 3D scene and
 * the floor plan only draw the resulting presences.
 */

const office = useLive(
  async () => {
    const [agents, pending] = await Promise.all([api.agents(), api.approvals("pending")]);
    const runLists = await Promise.all(agents.map((a) => api.agentRuns(a.key)));
    const runs = new Map<string, AgentRun[]>(agents.map((a, i) => [a.key, runLists[i] ?? []]));
    const taskList = await Promise.all(
      taskIdsToLoad(runs).map((id) => api.task(id).catch(() => null)),
    );
    const tasks = new Map<string, Task>();
    for (const t of taskList) if (t) tasks.set(t.id, t);
    return { agents, runs, tasks, pendingApprovals: pending.length };
  },
  { debounceMs: 250 },
);

// A just-finished run's celebration ends on a timer derived from its persisted `endedAt`.
const now = ref(Date.now());
watch(office.data, () => (now.value = Date.now()));
const presences = computed(() => {
  const data = office.data.value;
  if (!data) return [];
  return data.agents.map((agent) =>
    derivePresence(agent, data.runs.get(agent.key) ?? [], data.tasks, now.value),
  );
});
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
watch(presences, (list) => {
  if (expiryTimer) clearTimeout(expiryTimer);
  const next = nextExpiry(list);
  if (next !== null)
    expiryTimer = setTimeout(() => (now.value = Date.now()), Math.max(0, next - Date.now()) + 50);
});
onUnmounted(() => {
  if (expiryTimer) clearTimeout(expiryTimer);
});

const sceneAgents = computed(() =>
  presences.value.map(toSceneAgent).filter((a): a is SceneAgent => a !== null),
);
const rooms = computed(() =>
  roomSummaries(presences.value, office.data.value?.pendingApprovals ?? 0),
);

const selected = ref<string | null>(null);
const selectedPresence = computed(
  () => presences.value.find((p) => p.agent.key === selected.value) ?? null,
);
const focus = ref<RoomId | null>(null);

// View mode: 3D when the browser can run it, otherwise (or by choice) the floor plan.
const VIEW_KEY = "atlas.office.view";
const canRun3d = webglAvailable();
const reducedMotion = prefersReducedMotion();
const stored = localStorage.getItem(VIEW_KEY);
const mode = ref<"3d" | "plan">(canRun3d && stored !== "plan" ? "3d" : "plan");
const sceneState = ref<"loading" | "ready" | "failed">("loading");
const failure = ref<string | null>(null);
const attempt = ref(0);
const showPerf = ref(new URLSearchParams(location.search).has("perf"));

function setMode(next: "3d" | "plan") {
  mode.value = next;
  localStorage.setItem(VIEW_KEY, next);
  if (next === "3d") {
    failure.value = null;
    attempt.value += 1;
  }
}
function onSceneState(state: "loading" | "ready" | "failed", message?: string) {
  sceneState.value = state;
  if (state === "failed") failure.value = message ?? "The 3D office could not start.";
}
const show3d = computed(() => mode.value === "3d" && canRun3d && failure.value === null);
</script>

<template>
  <section class="office-view">
    <div class="row office-header">
      <h1 class="grow">Office</h1>
      <div class="tabs" role="group" aria-label="View">
        <button
          type="button"
          :class="{ active: mode === '3d' }"
          :disabled="!canRun3d"
          :aria-pressed="mode === '3d'"
          @click="setMode('3d')"
        >
          3D office
        </button>
        <button
          type="button"
          :class="{ active: mode === 'plan' }"
          :aria-pressed="mode === 'plan'"
          @click="setMode('plan')"
        >
          Floor plan
        </button>
      </div>
      <label v-if="show3d" class="small perf-toggle"
        ><input v-model="showPerf" type="checkbox" /> Performance</label
      >
    </div>

    <nav class="tabs room-nav" aria-label="Rooms">
      <button type="button" :class="{ active: focus === null }" @click="focus = null">
        Whole office
      </button>
      <button
        v-for="room in ROOMS"
        :key="room.id"
        type="button"
        :class="{ active: focus === room.id }"
        :data-room="room.id"
        @click="focus = room.id"
      >
        {{ room.name }}
      </button>
    </nav>

    <p v-if="!canRun3d" class="card small" role="note">
      This browser cannot run the 3D office (WebGL 2 is unavailable), so the floor plan is shown.
    </p>
    <p v-if="failure" class="card small" role="alert" data-testid="office-failure">
      The 3D office could not load: {{ failure }} Showing the floor plan instead.
      <button type="button" class="link" @click="setMode('3d')">Try again</button>
    </p>
    <p v-if="connection.state !== 'online'" class="card small" role="status">
      Live updates are disconnected; showing the last loaded state.
    </p>
    <p v-if="office.error.value" class="error" role="alert">{{ office.error.value }}</p>

    <div class="split office-split">
      <div>
        <OfficeCanvas
          v-if="show3d"
          :key="attempt"
          :agents="sceneAgents"
          :rooms="rooms"
          :selected="selected"
          :focus="focus"
          :reduced-motion="reducedMotion"
          :show-perf="showPerf"
          @select="selected = $event"
          @focus="focus = $event"
          @state="onSceneState"
        />
        <FloorPlan
          v-else
          :presences="presences"
          :rooms="rooms"
          :selected="selected"
          :focus="focus"
          @select="selected = $event"
        />
      </div>
      <div>
        <AgentProfile
          v-if="selectedPresence"
          :presence="selectedPresence"
          @close="selected = null"
        />
        <div class="card">
          <h2>Roster</h2>
          <p v-if="office.loading.value" class="muted small">Loading…</p>
          <ul class="list compact">
            <li v-for="p in presences" :key="p.agent.key">
              <button
                type="button"
                class="link roster-agent row"
                :data-testid="`roster-${p.agent.key}`"
                :aria-pressed="selected === p.agent.key"
                @click="selected = p.agent.key"
              >
                <span class="grow">{{ p.agent.displayName }}</span>
                <StatusBadge :status="p.status" :tone="p.tone" />
              </button>
            </li>
          </ul>
        </div>
      </div>
    </div>
  </section>
</template>
