<script setup lang="ts">
import { ref } from "vue";

import { api } from "../../api/endpoints.js";
import { errorMessage } from "../../format.js";
import { useLive } from "../../state/useLive.js";

/** A project's model-spend budget (ADR-014). Changing it is an owner action, audited. */
const props = defineProps<{ projectId: string }>();
const budget = useLive(() => api.budget(props.projectId), {
  relevant: (e) => e.projectId === props.projectId && e.stream === "agent",
  debounceMs: 500,
});
const editing = ref(false);
const value = ref("");
const error = ref<string | null>(null);

function edit() {
  value.value = String(budget.data.value?.limitUsd ?? "");
  editing.value = true;
}
async function save(limit: number | null) {
  error.value = null;
  try {
    budget.data.value = await api.setBudget(props.projectId, limit);
    editing.value = false;
  } catch (e) {
    error.value = errorMessage(e);
  }
}
function submit() {
  const n = Number(value.value);
  if (!Number.isFinite(n) || n <= 0) {
    error.value = "Enter a positive amount in USD.";
    return;
  }
  void save(n);
}
const usd = (v: number) => `$${v.toFixed(2)}`;
</script>

<template>
  <section v-if="budget.data.value" class="card budget" data-testid="budget-panel">
    <div class="row">
      <h3 class="grow">Model budget</h3>
      <span
        v-if="budget.data.value.exhausted"
        class="badge bad"
        data-testid="budget-state"
        data-state="exhausted"
        >exhausted</span
      >
      <span
        v-else-if="budget.data.value.warning"
        class="badge warn"
        data-testid="budget-state"
        data-state="warning"
        >over 80%</span
      >
      <span v-else class="badge good" data-testid="budget-state" data-state="ok">ok</span>
    </div>
    <div
      class="meter"
      role="meter"
      :aria-valuenow="budget.data.value.spentUsd"
      aria-valuemin="0"
      :aria-valuemax="budget.data.value.limitUsd"
      aria-label="Estimated spend against budget"
    >
      <span
        :class="{
          bad: budget.data.value.exhausted,
          warn: budget.data.value.warning && !budget.data.value.exhausted,
        }"
        :style="{ width: `${Math.min(100, budget.data.value.usedFraction * 100)}%` }"
      />
    </div>
    <p class="small">
      {{ usd(budget.data.value.spentUsd) }} of {{ usd(budget.data.value.limitUsd) }}
      <span class="muted"
        >({{ budget.data.value.source === "project" ? "project limit" : "default limit" }})</span
      >
    </p>
    <p v-if="budget.data.value.unpricedCalls > 0" class="small muted">
      {{ budget.data.value.unpricedCalls }} model call(s) have no known price and count as $0.
    </p>
    <p v-if="budget.data.value.exhausted" class="small error">
      New agent work is refused until the budget is raised.
    </p>
    <form v-if="editing" class="inline-form" @submit.prevent="submit">
      <input v-model="value" aria-label="Budget in USD" inputmode="decimal" />
      <button type="submit">Save</button>
      <button type="button" class="secondary" @click="editing = false">Cancel</button>
    </form>
    <div v-else class="actions">
      <button type="button" class="secondary" @click="edit">Change budget</button>
      <button
        v-if="budget.data.value.source === 'project'"
        type="button"
        class="link"
        @click="save(null)"
      >
        Use default
      </button>
    </div>
    <p v-if="error" class="error small" role="alert">{{ error }}</p>
    <p class="muted small">
      Estimates use list prices ({{
        budget.data.value.pricingVersions.join(", ") || "no usage yet"
      }}).
    </p>
  </section>
</template>
