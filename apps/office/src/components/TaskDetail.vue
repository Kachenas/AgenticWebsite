<script setup lang="ts">
import { computed } from "vue";

import { api } from "../api/endpoints.js";
import { label, timeAgo } from "../format.js";
import { useLive } from "../state/useLive.js";
import StatusBadge from "./StatusBadge.vue";

const props = defineProps<{ taskId: string; projectId: string }>();

const detail = useLive(
  async () => {
    const [task, events, defects, loops, runs] = await Promise.all([
      api.task(props.taskId),
      api.taskEvents(props.taskId),
      api.defects(props.taskId),
      api.qaLoops(props.taskId),
      api.projectRuns(props.projectId),
    ]);
    return { task, events, defects, loops, runs: runs.filter((r) => r.taskId === props.taskId) };
  },
  { relevant: (e) => e.projectId === props.projectId },
);
const loop = computed(() => detail.data.value?.loops[0] ?? null);
</script>

<template>
  <aside class="card detail" data-testid="task-detail">
    <p v-if="detail.error.value" class="error">{{ detail.error.value }}</p>
    <template v-if="detail.data.value">
      <header class="row">
        <h2 class="grow">
          {{ detail.data.value.task.planKey }} · {{ detail.data.value.task.title }}
        </h2>
        <StatusBadge :status="detail.data.value.task.status" data-testid="task-status" />
      </header>
      <p class="pre">{{ detail.data.value.task.description }}</p>

      <h3>Acceptance criteria</h3>
      <ul>
        <li v-for="criterion in detail.data.value.task.acceptanceCriteria" :key="criterion">
          {{ criterion }}
          <template
            v-for="r in detail.data.value.task.completionEvidence?.acceptanceResults ?? []"
            :key="r.criterion"
          >
            <StatusBadge
              v-if="r.criterion === criterion"
              :status="r.result === 'pass' ? 'passed' : r.result"
            />
          </template>
        </li>
      </ul>

      <template v-if="loop">
        <h3>QA loop</h3>
        <p class="row">
          <StatusBadge :status="loop.status" />
          <span class="small">{{ loop.qaRuns }} / {{ loop.maxQaRuns }} QA runs</span>
        </p>
        <p v-if="loop.escalationReason" class="error">Needs you: {{ loop.escalationReason }}</p>
      </template>

      <template v-if="detail.data.value.defects.length">
        <h3>Defects</h3>
        <article
          v-for="d in detail.data.value.defects"
          :key="d.id"
          class="defect-card"
          data-testid="defect"
        >
          <header class="row">
            <strong class="grow">{{ d.testCaseKey }} · {{ d.title }}</strong>
            <StatusBadge :status="d.severity" />
            <StatusBadge :status="d.status" />
          </header>
          <ol class="small">
            <li v-for="step in d.reproductionSteps" :key="step">{{ step }}</li>
          </ol>
          <p class="small"><strong>Expected:</strong> {{ d.expected }}</p>
          <p class="small"><strong>Actual:</strong> {{ d.actual }}</p>
          <p v-if="d.evidence.consoleErrors.length" class="small">
            <strong>Console:</strong> {{ d.evidence.consoleErrors.join(" | ") }}
          </p>
          <div class="thumbs">
            <a
              v-for="id in d.evidence.artifactIds"
              :key="id"
              :href="api.artifactUrl(id)"
              target="_blank"
              rel="noopener noreferrer"
              >evidence</a
            >
          </div>
          <p class="muted small">{{ d.fixAttempts }} fix attempt(s)</p>
        </article>
      </template>

      <h3 class="row">
        <span class="grow">Runs</span>
        <RouterLink
          class="small"
          data-testid="task-trace-link"
          :to="{ name: 'task-trace', params: { taskId: detail.data.value.task.id } }"
          >Trace</RouterLink
        >
      </h3>
      <p v-if="detail.data.value.runs.length === 0" class="muted">No agent has run on this task.</p>
      <ul class="list compact">
        <li v-for="r in detail.data.value.runs" :key="r.id" class="row">
          <StatusBadge :status="r.status" />
          <span class="small grow"
            >{{ label(r.agentKey)
            }}<template v-if="r.outcome"> · {{ label(r.outcome) }}</template></span
          >
          <span v-if="r.error" class="error small">{{ r.error.message }}</span>
          <span class="muted small">{{ timeAgo(r.createdAt) }}</span>
        </li>
      </ul>

      <h3>History</h3>
      <ul class="list compact">
        <li v-for="e in detail.data.value.events.slice().reverse()" :key="e.id" class="small">
          <span class="muted">{{ timeAgo(e.occurredAt) }}</span> {{ label(e.eventType) }}
          <template v-if="typeof e.payload['reason'] === 'string'">
            — {{ e.payload["reason"] }}</template
          >
        </li>
      </ul>
    </template>
  </aside>
</template>
