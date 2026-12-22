<script setup lang="ts">
import type { AtlasEvent } from "@atlas/contracts";
import { ref, watch } from "vue";

import { api } from "../api/endpoints.js";
import { eventSummary, label, timeAgo } from "../format.js";
import { forProject, mergeEvents } from "../state/events.js";
import { useLive } from "../state/useLive.js";

const props = defineProps<{ projectId: string }>();
const timeline = ref<AtlasEvent[]>([]);

// Live events are merged immediately (deduplicated, ordered); the API list is authoritative and
// replaces the view on load, after reconnects, and after each debounced refresh.
const events = useLive(() => api.events(props.projectId), {
  relevant: forProject(props.projectId),
  onEvent: (event) => {
    timeline.value = mergeEvents(timeline.value, [event]);
  },
});
watch(events.data, (fresh) => {
  if (fresh) timeline.value = mergeEvents([], fresh);
});
</script>

<template>
  <section class="card">
    <h2>Activity</h2>
    <p v-if="timeline.length === 0" class="muted">Nothing has happened yet.</p>
    <ol class="timeline" data-testid="timeline">
      <li v-for="e in timeline" :key="e.eventId" :data-event-type="e.eventType">
        <span class="muted small">{{ timeAgo(e.occurredAt) }}</span>
        <span class="badge neutral">{{ e.stream }}</span>
        <strong>{{ label(e.eventType) }}</strong>
        <span class="small">{{ eventSummary(e.payload) }}</span>
        <span class="muted small">by {{ e.actor.id }}</span>
      </li>
    </ol>
  </section>
</template>
