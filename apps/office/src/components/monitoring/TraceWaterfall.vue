<script setup lang="ts">
import type { Trace, TraceSpan } from "@atlas/contracts";
import { computed, ref } from "vue";

/**
 * One trace as a waterfall: spans ordered by start, indented by depth, with a bar placed on the
 * trace's timeline. Attribute values are shown as text only.
 */
const props = defineProps<{ trace: Trace }>();

interface Row {
  span: TraceSpan;
  depth: number;
  offsetPct: number;
  widthPct: number;
}

const rows = computed<Row[]>(() => {
  const spans = [...props.trace.spans].sort(
    (a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt),
  );
  if (spans.length === 0) return [];
  const start = Math.min(...spans.map((s) => Date.parse(s.startedAt)));
  const end = Math.max(...spans.map((s) => Date.parse(s.startedAt) + s.durationMs));
  const total = Math.max(1, end - start);
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const depthOf = (span: TraceSpan): number => {
    let depth = 0;
    let parent = span.parentSpanId ? byId.get(span.parentSpanId) : undefined;
    while (parent && depth < 20) {
      depth += 1;
      parent = parent.parentSpanId ? byId.get(parent.parentSpanId) : undefined;
    }
    return depth;
  };
  return spans.map((span) => ({
    span,
    depth: depthOf(span),
    offsetPct: ((Date.parse(span.startedAt) - start) / total) * 100,
    widthPct: Math.max(0.5, (span.durationMs / total) * 100),
  }));
});
const totalMs = computed(() => {
  const spans = props.trace.spans;
  if (spans.length === 0) return 0;
  const start = Math.min(...spans.map((s) => Date.parse(s.startedAt)));
  const end = Math.max(...spans.map((s) => Date.parse(s.startedAt) + s.durationMs));
  return end - start;
});
const open = ref<string | null>(null);
const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v.toFixed(1)} ms`);
</script>

<template>
  <div class="waterfall" :data-trace="trace.traceId">
    <p class="muted small">
      Trace <code>{{ trace.traceId }}</code> · {{ trace.spans.length }} spans · {{ ms(totalMs) }}
    </p>
    <ul class="list">
      <li
        v-for="row in rows"
        :key="row.span.spanId"
        class="span-row"
        :class="{ error: row.span.status === 'error' }"
        :data-span="row.span.name"
      >
        <button
          type="button"
          class="span-name link"
          :style="{ paddingLeft: `${row.depth * 0.9}rem` }"
          :aria-expanded="open === row.span.spanId"
          @click="open = open === row.span.spanId ? null : row.span.spanId"
        >
          {{ row.span.name }}
        </button>
        <span class="span-track" aria-hidden="true">
          <span
            class="span-bar"
            :style="{ left: `${row.offsetPct}%`, width: `${row.widthPct}%` }"
          />
        </span>
        <span class="small muted span-ms">{{ ms(row.span.durationMs) }}</span>
        <dl v-if="open === row.span.spanId" class="span-attributes small">
          <template v-if="row.span.statusMessage">
            <dt>status</dt>
            <dd class="error">{{ row.span.statusMessage }}</dd>
          </template>
          <template v-for="(value, key) in row.span.attributes" :key="key">
            <dt>{{ key }}</dt>
            <dd>{{ value }}</dd>
          </template>
        </dl>
      </li>
    </ul>
  </div>
</template>
