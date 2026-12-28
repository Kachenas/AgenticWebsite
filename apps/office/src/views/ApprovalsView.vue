<script setup lang="ts">
import type { ApprovalDecision, ApprovalStatus } from "@atlas/contracts";
import { computed, reactive, ref } from "vue";

import { api } from "../api/endpoints.js";
import { errorMessage, label, timeAgo } from "../format.js";
import StatusBadge from "../components/StatusBadge.vue";
import { useLive } from "../state/useLive.js";

const relevant = (e: { eventType: string }) =>
  e.eventType.startsWith("approval.") || e.eventType === "workflow.waiting";
const pending = useLive(() => api.approvals("pending"), { relevant });

// Decided approvals (newest 100 of any status), with project names for context. The decision
// note is the reviewer's comment, so a past "request changes" or rejection can be re-read.
const history = useLive(
  async () => {
    const [approvals, projects] = await Promise.all([api.approvals(), api.projects()]);
    const names = new Map(projects.map((p) => [p.id, p.name]));
    return approvals
      .filter((a) => a.status !== "pending")
      .map((approval) => ({ approval, projectName: names.get(approval.projectId) ?? null }));
  },
  { relevant },
);
const filter = ref<"all" | ApprovalStatus>("all");
const shown = computed(() =>
  (history.data.value ?? []).filter(
    (h) => filter.value === "all" || h.approval.status === filter.value,
  ),
);
const FILTERS = ["all", "approved", "revision_requested", "rejected", "cancelled"] as const;
const comments = reactive<Record<string, string>>({});
const busy = ref<string | null>(null);
const error = ref<string | null>(null);

async function decide(approvalId: string, decision: ApprovalDecision) {
  busy.value = approvalId;
  error.value = null;
  try {
    const comment = comments[approvalId]?.trim();
    await api.decide(
      approvalId,
      decision,
      comment === undefined || comment === "" ? undefined : comment,
    );
    await Promise.all([pending.refresh(), history.refresh()]);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <section>
    <h1>Approval inbox</h1>
    <p class="muted">Decisions are checked on the server: only the signed-in owner can approve.</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="pending.loading.value" class="muted">Loading…</p>
    <p v-else-if="pending.data.value?.length === 0" class="muted">Nothing is waiting for you.</p>
    <article
      v-for="approval in pending.data.value ?? []"
      :key="approval.id"
      class="card"
      data-testid="approval"
    >
      <header class="row">
        <strong class="grow">{{ label(approval.actionType) }}</strong>
        <span class="muted small"
          >requested {{ timeAgo(approval.createdAt) }} by {{ approval.requestedBy.id }}</span
        >
      </header>
      <p>
        <RouterLink :to="{ name: 'project', params: { projectId: approval.projectId } }"
          >Review the plan in its project</RouterLink
        >
      </p>
      <textarea
        v-model="comments[approval.id]"
        placeholder="Comment (required to request changes)"
        aria-label="Decision comment"
        rows="2"
      />
      <div class="actions">
        <button
          type="button"
          :disabled="busy === approval.id"
          @click="decide(approval.id, 'approve')"
        >
          Approve
        </button>
        <button
          type="button"
          class="secondary"
          :disabled="busy === approval.id || !comments[approval.id]?.trim()"
          @click="decide(approval.id, 'request_revision')"
        >
          Request changes
        </button>
        <button
          type="button"
          class="danger"
          :disabled="busy === approval.id"
          @click="decide(approval.id, 'reject')"
        >
          Reject
        </button>
      </div>
    </article>

    <section class="card" data-testid="approval-history">
      <header class="row">
        <h2 class="grow">History</h2>
        <label class="small" for="history-filter">Show</label>
        <select id="history-filter" v-model="filter" data-testid="history-filter">
          <option v-for="f in FILTERS" :key="f" :value="f">{{ label(f) }}</option>
        </select>
      </header>
      <p v-if="history.error.value" class="error">{{ history.error.value }}</p>
      <p v-else-if="history.data.value && shown.length === 0" class="muted">
        No decided approvals{{ filter === "all" ? "" : ` with status “${label(filter)}”` }}.
      </p>
      <ul class="list">
        <li
          v-for="{ approval, projectName } in shown"
          :key="approval.id"
          class="history-item"
          :data-testid="`history-${approval.id}`"
        >
          <div class="row">
            <StatusBadge :status="approval.status" />
            <strong class="grow">{{ label(approval.actionType) }}</strong>
            <RouterLink
              class="small"
              :to="{ name: 'project', params: { projectId: approval.projectId } }"
              >{{ projectName ?? "project" }}</RouterLink
            >
          </div>
          <p class="small muted">
            requested {{ timeAgo(approval.createdAt) }} by {{ approval.requestedBy.id }}
            <template v-if="approval.reviewedAt">
              · decided {{ timeAgo(approval.reviewedAt) }}
              <template v-if="approval.reviewedBy"> by {{ approval.reviewedBy.id }}</template>
            </template>
          </p>
          <blockquote v-if="approval.decisionNote" class="small pre" data-testid="decision-note">
            {{ approval.decisionNote }}
          </blockquote>
        </li>
      </ul>
    </section>
  </section>
</template>
