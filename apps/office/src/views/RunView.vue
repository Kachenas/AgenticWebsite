<script setup lang="ts">
import type { ToolCall } from "@atlas/contracts";
import { computed } from "vue";

import { api } from "../api/endpoints.js";
import StatusBadge from "../components/StatusBadge.vue";
import { errorMessage, label, timeAgo } from "../format.js";
import { useLive } from "../state/useLive.js";

const props = defineProps<{ runId: string }>();

// Tool calls are recorded by the runtime as they are authorized (ADR-009), not reported by the
// agent, so this is the evidence of what a run actually did, including what it was refused.
const detail = useLive(
  async () => {
    // The run is the record; if its tool calls cannot be loaded, still show the run.
    const [run, calls] = await Promise.all([
      api.run(props.runId),
      api.toolCalls(props.runId).then(
        (items) => ({ items: items.slice().sort((a, b) => a.sequence - b.sequence), error: null }),
        (e: unknown) => ({ items: [] as ToolCall[], error: errorMessage(e) }),
      ),
    ]);
    return { run, calls: calls.items, callsError: calls.error };
  },
  { relevant: (e) => e.subject.type === "agent_run" && e.subject.id === props.runId },
);

const counts = computed(() => {
  const calls = detail.data.value?.calls ?? [];
  return {
    total: calls.length,
    failed: calls.filter((c) => c.status === "failed").length,
    denied: calls.filter((c) => c.status === "denied").length,
  };
});

const duration = computed(() => {
  const run = detail.data.value?.run;
  if (!run?.startedAt) return null;
  const end = run.endedAt ? Date.parse(run.endedAt) : Date.now();
  return ms(end - Date.parse(run.startedAt));
});

function ms(value: number): string {
  return value < 1_000 ? `${String(value)} ms` : `${(value / 1_000).toFixed(1)} s`;
}
/** One line per summary field; values are already compact and redacted by the server. */
function summary(record: Record<string, unknown>): string {
  return Object.entries(record)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ");
}
const rowClass = (c: ToolCall) => ({
  denied: c.status === "denied",
  failed: c.status === "failed",
});
</script>

<template>
  <section>
    <p v-if="detail.error.value" class="error">{{ detail.error.value }}</p>
    <p v-else-if="detail.loading.value" class="muted">Loading…</p>
    <template v-if="detail.data.value">
      <header class="row">
        <h1 class="grow">{{ label(detail.data.value.run.agentKey) }} run</h1>
        <StatusBadge :status="detail.data.value.run.status" data-testid="run-status" />
        <StatusBadge v-if="detail.data.value.run.outcome" :status="detail.data.value.run.outcome" />
      </header>

      <section class="card" data-testid="run-summary">
        <dl>
          <dt>Run</dt>
          <dd>
            <code class="small">{{ detail.data.value.run.id }}</code>
          </dd>
          <dt>Project</dt>
          <dd>
            <RouterLink
              :to="{ name: 'project', params: { projectId: detail.data.value.run.projectId } }"
              >open project</RouterLink
            >
            <template v-if="detail.data.value.run.taskId">
              ·
              <RouterLink
                :to="{ name: 'task-trace', params: { taskId: detail.data.value.run.taskId } }"
                >task trace</RouterLink
              >
            </template>
          </dd>
          <dt>Model</dt>
          <dd>
            {{ detail.data.value.run.provider }} · {{ detail.data.value.run.model }}
            <span v-if="detail.data.value.run.promptVersion" class="muted small">
              · prompt {{ detail.data.value.run.promptVersion }}</span
            >
          </dd>
          <dt>Timing</dt>
          <dd>
            created {{ timeAgo(detail.data.value.run.createdAt) }}
            <template v-if="duration"> · ran {{ duration }}</template>
            <template v-if="!detail.data.value.run.endedAt && detail.data.value.run.startedAt">
              (still running)</template
            >
          </dd>
          <dt>Usage</dt>
          <dd class="small" data-testid="run-usage">
            {{ detail.data.value.run.usage.calls }} model call(s) ·
            {{ detail.data.value.run.usage.inputTokens }} in /
            {{ detail.data.value.run.usage.outputTokens }} out tokens ·
            {{
              detail.data.value.run.usage.estimatedCostUsd === null
                ? "cost unknown"
                : `$${detail.data.value.run.usage.estimatedCostUsd.toFixed(2)}`
            }}
          </dd>
        </dl>
        <p v-if="detail.data.value.run.error" class="error" data-testid="run-error">
          {{ label(detail.data.value.run.error.code) }}: {{ detail.data.value.run.error.message }}
        </p>
      </section>

      <section class="card" data-testid="tool-calls">
        <h2>
          Tool calls
          <span class="muted small"
            >{{ counts.total }} · {{ counts.failed }} failed · {{ counts.denied }} denied</span
          >
        </h2>
        <p v-if="detail.data.value.callsError" class="error" data-testid="tool-calls-error">
          Tool calls could not be loaded: {{ detail.data.value.callsError }}
        </p>
        <p v-else-if="counts.total === 0" class="muted">
          This run made no tool calls. Planning runs make structured model calls only.
        </p>
        <table v-else class="table small">
          <thead>
            <tr>
              <th>#</th>
              <th>Tool</th>
              <th>Result</th>
              <th>Time</th>
              <th>Input</th>
              <th>Output / error</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="c in detail.data.value.calls"
              :key="c.id"
              :class="rowClass(c)"
              :data-testid="`tool-call-${String(c.sequence)}`"
            >
              <td>{{ c.sequence }}</td>
              <td>
                <code>{{ c.toolName }}</code>
              </td>
              <td><StatusBadge :status="c.status" /></td>
              <td>{{ ms(c.durationMs) }}</td>
              <td class="pre">{{ summary(c.inputSummary) }}</td>
              <td class="pre">
                <span v-if="c.error" class="error"
                  >{{ label(c.error.code) }}: {{ c.error.message }}</span
                >
                <template v-else>{{ summary(c.outputSummary) }}</template>
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
  </section>
</template>
