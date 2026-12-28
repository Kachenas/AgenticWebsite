<script setup lang="ts">
import type { Worker } from "@atlas/contracts";
import { onMounted, onUnmounted, ref } from "vue";

import { api } from "../api/endpoints.js";
import StatusBadge from "../components/StatusBadge.vue";
import { errorMessage, label, timeAgo } from "../format.js";
import { session } from "../state/session.js";
import { useLive } from "../state/useLive.js";

// Worker heartbeats are not events, so the page also polls (like Monitoring).
const workers = useLive(() => api.workers(), { relevant: () => false });
let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  timer = setInterval(() => void workers.refresh(), 10_000);
});
onUnmounted(() => {
  if (timer) clearInterval(timer);
});

const isOwner = () => session.current?.user.role === "owner";
// A stopped worker re-registers itself when it starts; it cannot be enabled from here.
const canDisable = (w: Worker) => w.status === "active" || w.status === "draining";
const canEnable = (w: Worker) => w.status === "disabled";

const confirming = ref<string | null>(null);
const busy = ref(false);
const note = ref<{ id: string; text: string; error: boolean } | null>(null);

async function setStatus(w: Worker, status: "active" | "disabled") {
  confirming.value = null;
  busy.value = true;
  try {
    await api.setWorkerStatus(w.id, status);
    note.value = {
      id: w.id,
      text:
        status === "disabled"
          ? "Disabled. It takes no new jobs; jobs it is running finish."
          : "Enabled. It takes jobs again.",
      error: false,
    };
    await workers.refresh();
  } catch (e) {
    note.value = { id: w.id, text: errorMessage(e), error: true };
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section>
    <h1>Workers</h1>
    <p class="muted">
      Workers run developer, QA, and delivery jobs when Atlas runs in queue mode (ADR-017).
      Disabling a worker is audited and only the owner can do it.
    </p>
    <p v-if="workers.error.value" class="error">{{ workers.error.value }}</p>

    <template v-if="workers.data.value">
      <section class="card" data-testid="queue">
        <h2>Queue</h2>
        <p v-if="workers.data.value.queue === null" class="muted" data-testid="inline-mode">
          No job queue in use: agent work runs inside the API process (inline mode), so no workers
          are needed.
        </p>
        <table v-else class="table small">
          <thead>
            <tr>
              <th>Job kind</th>
              <th>Waiting</th>
              <th>Active</th>
              <th>Delayed</th>
              <th>Failed</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(counts, kind) in workers.data.value.queue" :key="kind">
              <td>{{ label(String(kind)) }}</td>
              <td>{{ counts["waiting"] ?? 0 }}</td>
              <td>{{ counts["active"] ?? 0 }}</td>
              <td>{{ counts["delayed"] ?? 0 }}</td>
              <td :class="{ error: (counts['failed'] ?? 0) > 0 }">{{ counts["failed"] ?? 0 }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="card" data-testid="workers">
        <h2>Registered workers</h2>
        <p v-if="workers.data.value.items.length === 0" class="muted">No worker has registered.</p>
        <ul class="list">
          <li
            v-for="w in workers.data.value.items"
            :key="w.id"
            class="worker"
            :data-testid="`worker-${w.id}`"
          >
            <div class="row">
              <strong class="grow">{{ w.name }}</strong>
              <StatusBadge :status="w.status" data-testid="worker-status" />
              <StatusBadge :status="w.freshness" />
            </div>
            <p class="small muted">
              {{ w.host }} · v{{ w.version }} · {{ w.capabilities.map(label).join(", ") }} ·
              {{ w.activeJobs }} active job(s) · seen {{ timeAgo(w.lastSeenAt) }}
            </p>
            <div v-if="isOwner()" class="actions">
              <template v-if="canDisable(w)">
                <template v-if="confirming === w.id">
                  <span class="small">Stop this worker taking new jobs?</span>
                  <button
                    type="button"
                    class="danger"
                    :disabled="busy"
                    data-testid="confirm-disable-worker"
                    @click="setStatus(w, 'disabled')"
                  >
                    Yes, disable
                  </button>
                  <button type="button" class="secondary" @click="confirming = null">Keep</button>
                </template>
                <button
                  v-else
                  type="button"
                  class="secondary"
                  :disabled="busy"
                  data-testid="disable-worker"
                  @click="confirming = w.id"
                >
                  Disable
                </button>
              </template>
              <button
                v-if="canEnable(w)"
                type="button"
                :disabled="busy"
                data-testid="enable-worker"
                @click="setStatus(w, 'active')"
              >
                Enable
              </button>
            </div>
            <p
              v-if="note?.id === w.id"
              :class="note.error ? 'error small' : 'muted small'"
              role="status"
            >
              {{ note.text }}
            </p>
          </li>
        </ul>
      </section>
    </template>
  </section>
</template>
