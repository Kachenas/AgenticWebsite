<script setup lang="ts">
import { isTerminalAgentStatus, type AgentRun } from "@atlas/contracts";
import { computed, ref } from "vue";

import { api } from "../api/endpoints.js";
import { errorMessage, label, timeAgo } from "../format.js";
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

// Package this task's branch (ADR-015); progress and the report are in the project's Website panel.
const delivery = ref<string | null>(null);
async function packageBranch() {
  try {
    const created = await api.createDelivery(props.projectId, props.taskId);
    delivery.value = `Packaging ${created.branch}; see Deliveries on the overview.`;
  } catch (e) {
    delivery.value = errorMessage(e);
  }
}

// Cancel a developer or QA run (planning runs are cancelled through their workflow). In queue
// mode a run on another worker is only marked for cancellation; that worker stops it, and the
// run list updates from the resulting events.
const CANCELLABLE_AGENTS = new Set(["full-stack-developer", "qa-engineer"]);
const cancellable = (r: AgentRun) =>
  CANCELLABLE_AGENTS.has(r.agentKey) && !isTerminalAgentStatus(r.status);
const confirming = ref<string | null>(null);
const cancelling = ref<string | null>(null);
const cancelNote = ref<{ runId: string; text: string; error: boolean } | null>(null);
async function cancelRun(runId: string) {
  confirming.value = null;
  cancelling.value = runId;
  try {
    const result = await api.cancelRun(runId);
    cancelNote.value = {
      runId,
      text:
        result.status === "cancelled"
          ? "Run cancelled."
          : "Cancellation requested; the worker running it will stop it.",
      error: false,
    };
    await detail.refresh();
  } catch (e) {
    cancelNote.value = { runId, text: errorMessage(e), error: true };
  } finally {
    cancelling.value = null;
  }
}

// Cancelling a QA loop stops further QA and fix rounds; a run already in progress keeps going
// until it finishes or is cancelled from the run list below.
const confirmingLoop = ref(false);
const loopNote = ref<{ text: string; error: boolean } | null>(null);
async function cancelLoop(loopId: string) {
  confirmingLoop.value = false;
  try {
    const result = await api.cancelQaLoop(loopId);
    loopNote.value =
      result.status === "cancelled"
        ? { text: "QA loop cancelled; no further QA or fix rounds will start.", error: false }
        : { text: `The loop had already ended (${result.status}).`, error: false };
    await detail.refresh();
  } catch (e) {
    loopNote.value = { text: errorMessage(e), error: true };
  }
}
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
        <p v-if="loop.status === 'active'" class="row">
          <template v-if="confirmingLoop">
            <span class="small">Stop QA and fix rounds for this task?</span>
            <button
              type="button"
              class="danger"
              data-testid="confirm-cancel-loop"
              @click="cancelLoop(loop.id)"
            >
              Yes, stop loop
            </button>
            <button type="button" class="secondary" @click="confirmingLoop = false">
              Keep looping
            </button>
          </template>
          <button
            v-else
            type="button"
            class="secondary"
            data-testid="cancel-loop"
            @click="confirmingLoop = true"
          >
            Stop QA loop
          </button>
        </p>
        <p v-if="loopNote" :class="loopNote.error ? 'error small' : 'muted small'" role="status">
          {{ loopNote.text }}
        </p>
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

      <p v-if="['in_review', 'completed'].includes(detail.data.value.task.status)" class="row">
        <button type="button" class="secondary" data-testid="package-task" @click="packageBranch">
          Package delivery
        </button>
        <span v-if="delivery" class="small muted" role="status">{{ delivery }}</span>
      </p>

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
          <RouterLink
            class="small"
            :to="{ name: 'run', params: { runId: r.id } }"
            :data-testid="`run-link-${r.id}`"
            >{{ timeAgo(r.createdAt) }}</RouterLink
          >
          <template v-if="cancellable(r)">
            <template v-if="confirming === r.id">
              <span class="small">Stop this run?</span>
              <button
                type="button"
                class="danger"
                :data-testid="`confirm-cancel-${r.id}`"
                @click="cancelRun(r.id)"
              >
                Yes, cancel
              </button>
              <button type="button" class="secondary" @click="confirming = null">
                Keep running
              </button>
            </template>
            <button
              v-else
              type="button"
              class="secondary"
              :data-testid="`cancel-run-${r.id}`"
              :disabled="cancelling === r.id"
              @click="confirming = r.id"
            >
              {{ cancelling === r.id ? "Cancelling…" : "Cancel run" }}
            </button>
          </template>
          <span
            v-if="cancelNote?.runId === r.id"
            :class="cancelNote.error ? 'error small' : 'muted small'"
            role="status"
            >{{ cancelNote.text }}</span
          >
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
