<script setup lang="ts">
import type { Trace } from "@atlas/contracts";

import { api } from "../api/endpoints.js";
import TraceWaterfall from "../components/monitoring/TraceWaterfall.vue";
import { useLive } from "../state/useLive.js";

/** One trace (`/traces/:traceId`) or every trace of a task (`/tasks/:taskId/trace`). */
const props = defineProps<{ traceId?: string; taskId?: string }>();
const traces = useLive<Trace[]>(
  async () =>
    props.taskId
      ? (await api.taskTrace(props.taskId)).traces
      : props.traceId
        ? [await api.trace(props.traceId)]
        : [],
  { relevant: () => false },
);
</script>

<template>
  <section>
    <h1>{{ taskId ? "Task trace" : "Trace" }}</h1>
    <p class="muted small">
      Spans from the API request through workflow steps, agent runs, model calls, and tool calls.
      Prompts and outputs are never recorded.
    </p>
    <p v-if="traces.error.value" class="error" role="alert">{{ traces.error.value }}</p>
    <p v-if="traces.loading.value" class="muted">Loading…</p>
    <p v-else-if="(traces.data.value ?? []).length === 0" class="muted">
      No spans recorded (they are kept for a limited time).
    </p>
    <article v-for="t in traces.data.value ?? []" :key="t.traceId" class="card">
      <TraceWaterfall :trace="t" />
    </article>
  </section>
</template>
