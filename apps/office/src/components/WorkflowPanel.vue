<script setup lang="ts">
import {
  ACTIVE_WORKFLOW_STATUSES,
  clarificationRequestSchema,
  projectPlanSchema,
  requirementsSchema,
  type ApprovalDecision,
  type WorkflowRun,
} from "@atlas/contracts";
import { computed, reactive, ref, watch } from "vue";
import { z } from "zod";

import { api } from "../api/endpoints.js";
import { errorMessage, label } from "../format.js";
import { forProject } from "../state/events.js";
import { useLive } from "../state/useLive.js";
import StatusBadge from "./StatusBadge.vue";

const props = defineProps<{ projectId: string }>();
const emit = defineEmits<{ planApproved: [] }>();

const clarificationDoc = z.object({
  summary: z.string(),
  clarification: clarificationRequestSchema,
});
const requirementsDoc = z.object({ summary: z.string(), requirements: requirementsSchema });
const planDoc = z.object({ summary: z.string(), plan: projectPlanSchema });

const workflows = useLive(() => api.workflows(props.projectId), {
  relevant: forProject(props.projectId),
});
const workflow = computed<WorkflowRun | null>(() => workflows.data.value?.[0] ?? null);
const canStart = computed(
  () =>
    !workflow.value ||
    ["failed", "cancelled"].includes(workflow.value.status) ||
    workflow.value.outcome === "rejected",
);

// Pause takes effect at the next step boundary; until then resume withdraws the request.
// Cancelling also cancels a pending approval, so it asks for confirmation first.
const isActive = computed(
  () =>
    !!workflow.value &&
    (ACTIVE_WORKFLOW_STATUSES as readonly string[]).includes(workflow.value.status),
);
const pausePending = computed(
  () => workflow.value?.status === "running" && workflow.value.pauseRequested,
);
const canPause = computed(
  () => workflow.value?.status === "running" && !workflow.value.pauseRequested,
);
const canResume = computed(() => workflow.value?.status === "paused" || pausePending.value);
const confirmingCancel = ref(false);

const brief = ref("");
const answers = reactive<Record<string, string>>({});
const comment = ref("");
const busy = ref(false);
const error = ref<string | null>(null);

const questions = ref<z.infer<typeof clarificationDoc> | null>(null);
const review = ref<{
  requirements: z.infer<typeof requirementsDoc>;
  plan: z.infer<typeof planDoc>;
} | null>(null);

// Load the documents the pending action refers to (authoritative content, validated).
watch(
  () => workflow.value?.pendingAction,
  async (action) => {
    questions.value = null;
    review.value = null;
    try {
      if (action?.type === "clarification") {
        const doc = clarificationDoc.parse((await api.document(action.requestDocumentId)).content);
        for (const q of doc.clarification.questions) answers[q.id] ??= q.suggestedDefault ?? "";
        questions.value = doc;
      } else if (action?.type === "approval") {
        const [req, plan] = await Promise.all([
          api.document(action.requirementsDocumentId),
          api.document(action.planDocumentId),
        ]);
        review.value = {
          requirements: requirementsDoc.parse(req.content),
          plan: planDoc.parse(plan.content),
        };
      }
    } catch (e) {
      error.value = errorMessage(e);
    }
  },
  { immediate: true },
);

async function act(fn: () => Promise<unknown>) {
  busy.value = true;
  error.value = null;
  try {
    await fn();
    await workflows.refresh();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}

const pause = (id: string) => act(() => api.pauseWorkflow(id));
const resume = (id: string) => act(() => api.resumeWorkflow(id));
const cancel = (id: string) => {
  confirmingCancel.value = false;
  return act(() => api.cancelWorkflow(id));
};
const start = () => act(() => api.startWorkflow(props.projectId, brief.value.trim()));
const answer = (workflowId: string) =>
  act(() =>
    api.answerClarifications(
      workflowId,
      Object.entries(answers)
        .filter(([, value]) => value.trim().length > 0)
        .map(([questionId, value]) => ({ questionId, answer: value.trim() })),
    ),
  );
const decide = (approvalId: string, decision: ApprovalDecision) =>
  act(async () => {
    await api.decide(approvalId, decision, comment.value.trim() || undefined);
    comment.value = "";
    if (decision === "approve") emit("planApproved");
  });
</script>

<template>
  <section class="card" data-testid="workflow">
    <header class="row">
      <h2 class="grow">Planning</h2>
      <template v-if="workflow">
        <span class="muted small">phase: {{ label(workflow.currentPhase) }}</span>
        <StatusBadge :status="workflow.status" data-testid="workflow-status" />
      </template>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <form v-if="canStart" @submit.prevent="start">
      <label for="brief">Website brief</label>
      <textarea
        id="brief"
        v-model="brief"
        rows="5"
        minlength="20"
        maxlength="20000"
        placeholder="Describe the website: purpose, audience, pages, features…"
      />
      <button type="submit" :disabled="busy || brief.trim().length < 20">
        Submit brief to the Project Manager
      </button>
    </form>

    <template v-else-if="workflow">
      <div v-if="isActive" class="actions" data-testid="workflow-controls">
        <button
          v-if="canPause"
          type="button"
          class="secondary"
          :disabled="busy"
          data-testid="pause-workflow"
          @click="pause(workflow.id)"
        >
          Pause
        </button>
        <button
          v-if="canResume"
          type="button"
          class="secondary"
          :disabled="busy"
          data-testid="resume-workflow"
          @click="resume(workflow.id)"
        >
          {{ pausePending ? "Keep going" : "Resume" }}
        </button>
        <template v-if="confirmingCancel">
          <span class="small"
            >Cancel planning?<template v-if="workflow.pendingAction?.type === 'approval'">
              The pending plan approval is cancelled too.</template
            ></span
          >
          <button
            type="button"
            class="danger"
            :disabled="busy"
            data-testid="confirm-cancel-workflow"
            @click="cancel(workflow.id)"
          >
            Yes, cancel
          </button>
          <button type="button" class="secondary" @click="confirmingCancel = false">
            Keep planning
          </button>
        </template>
        <button
          v-else
          type="button"
          class="secondary"
          :disabled="busy"
          data-testid="cancel-workflow"
          @click="confirmingCancel = true"
        >
          Cancel planning
        </button>
      </div>
      <p v-if="pausePending" class="muted small" role="status">
        Pause requested; planning stops after the current step.
      </p>
      <p v-if="workflow.status === 'paused'" class="muted" role="status">
        Planning is paused. Resume to continue where it stopped.
      </p>
      <p v-if="workflow.status === 'running'" class="muted">The Project Manager is working…</p>
      <p v-if="workflow.outcome === 'approved'" class="good-text">
        Plan approved. Tasks were created from it.
      </p>

      <form
        v-if="workflow.pendingAction?.type === 'clarification' && questions"
        @submit.prevent="answer(workflow.id)"
      >
        <h3>The Project Manager needs some answers</h3>
        <p class="muted">{{ questions.summary }}</p>
        <div v-for="q in questions.clarification.questions" :key="q.id" class="field">
          <label :for="`q-${q.id}`"
            >{{ q.id }} · {{ q.question }} <span class="badge warn">{{ q.priority }}</span></label
          >
          <p class="muted small">{{ q.reason }}</p>
          <textarea :id="`q-${q.id}`" v-model="answers[q.id]" rows="2" />
        </div>
        <button type="submit" :disabled="busy">Send answers</button>
      </form>

      <div v-if="workflow.pendingAction?.type === 'approval' && review" data-testid="plan-review">
        <h3>Review the requirements and plan</h3>
        <p>{{ review.requirements.summary }}</p>
        <h4>Goals</h4>
        <ul>
          <li v-for="goal in review.requirements.requirements.goals" :key="goal">{{ goal }}</li>
        </ul>
        <h4>Functional requirements</h4>
        <ul>
          <li v-for="fr in review.requirements.requirements.functional" :key="fr.id">
            <strong>{{ fr.id }}</strong> {{ fr.title }}
            <span class="muted small">({{ fr.priority }})</span>
          </li>
        </ul>
        <h4>Assumptions</h4>
        <ul>
          <li v-for="a in review.requirements.requirements.assumptions" :key="a.id">
            {{ a.statement }}
          </li>
        </ul>
        <h4>Out of scope</h4>
        <ul>
          <li v-for="x in review.requirements.requirements.exclusions" :key="x">{{ x }}</li>
        </ul>
        <h4>Plan</h4>
        <p class="muted">{{ review.plan.summary }}</p>
        <div v-for="m in review.plan.plan.milestones" :key="m.id" class="milestone">
          <strong>{{ m.id }} · {{ m.title }}</strong>
          <ul>
            <li
              v-for="t in review.plan.plan.tasks.filter((t) => t.milestoneId === m.id)"
              :key="t.id"
            >
              <strong>{{ t.id }}</strong> {{ t.title }}
              <span class="muted small"
                >→ {{ label(t.suggestedRole)
                }}<template v-if="t.dependsOn.length">
                  · after {{ t.dependsOn.join(", ") }}</template
                ></span
              >
              <ul class="small">
                <li v-for="c in t.acceptanceCriteria" :key="c">{{ c }}</li>
              </ul>
            </li>
          </ul>
        </div>
        <textarea
          v-model="comment"
          rows="2"
          placeholder="Comment (required to request changes)"
          aria-label="Decision comment"
        />
        <div class="actions">
          <button
            type="button"
            :disabled="busy"
            @click="decide(workflow.pendingAction.approvalId, 'approve')"
          >
            Approve plan
          </button>
          <button
            type="button"
            class="secondary"
            :disabled="busy || !comment.trim()"
            @click="decide(workflow.pendingAction.approvalId, 'request_revision')"
          >
            Request changes
          </button>
          <button
            type="button"
            class="danger"
            :disabled="busy"
            @click="decide(workflow.pendingAction.approvalId, 'reject')"
          >
            Reject
          </button>
        </div>
      </div>

      <div v-if="workflow.pendingAction?.type === 'retry'">
        <p class="error">
          The Project Manager step failed: {{ workflow.pendingAction.error.message }}
        </p>
        <button type="button" :disabled="busy" @click="act(() => api.retryWorkflow(workflow!.id))">
          Retry
        </button>
      </div>
    </template>
  </section>
</template>
