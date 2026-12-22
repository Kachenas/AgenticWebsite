<script setup lang="ts">
import type { ApprovalDecision } from "@atlas/contracts";
import { reactive, ref } from "vue";

import { api } from "../api/endpoints.js";
import { errorMessage, label, timeAgo } from "../format.js";
import { useLive } from "../state/useLive.js";

const pending = useLive(() => api.approvals("pending"), {
  relevant: (e) => e.eventType.startsWith("approval.") || e.eventType === "workflow.waiting",
});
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
    await pending.refresh();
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
  </section>
</template>
