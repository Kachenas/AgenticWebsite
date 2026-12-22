<script setup lang="ts">
import type { Delivery, DeliveryDetail } from "@atlas/contracts";
import { computed, onUnmounted, ref, watch } from "vue";

import { api } from "../../api/endpoints.js";
import { errorMessage, timeAgo } from "../../format.js";
import { useLive } from "../../state/useLive.js";
import StatusBadge from "../StatusBadge.vue";

/**
 * The project's website (ADR-015): the template chosen with the approved plan, its scaffold and
 * baseline checks, and delivery packages. Report values are agent and repository data: shown as
 * text only.
 */
const props = defineProps<{ projectId: string }>();

const template = useLive(() => api.projectTemplate(props.projectId), {
  relevant: (e) => e.projectId === props.projectId && e.stream !== "agent",
  debounceMs: 500,
});
const deliveries = useLive(() => api.deliveries(props.projectId));
const selected = ref<DeliveryDetail | null>(null);
const busy = ref(false);
const error = ref<string | null>(null);

// Deliveries build in the background: poll while any is building.
const building = computed(() => deliveries.data.value?.some((d) => d.status === "building"));
let poll: ReturnType<typeof setInterval> | null = null;
watch(
  building,
  (active) => {
    if (active && !poll) {
      poll = setInterval(() => {
        void deliveries.refresh();
        if (selected.value) void open(selected.value);
      }, 1_500);
    } else if (!active && poll) {
      clearInterval(poll);
      poll = null;
    }
  },
  { immediate: true },
);
onUnmounted(() => {
  if (poll) clearInterval(poll);
});

async function act(action: () => Promise<unknown>) {
  busy.value = true;
  error.value = null;
  try {
    await action();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
const scaffold = () =>
  act(async () => {
    await api.scaffold(props.projectId);
    await template.refresh();
  });
const deliver = () =>
  act(async () => {
    const created = await api.createDelivery(props.projectId);
    await deliveries.refresh();
    await open(created);
  });
async function open(delivery: Delivery) {
  try {
    selected.value = await api.delivery(delivery.id);
  } catch (e) {
    error.value = errorMessage(e);
  }
}
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "—");
</script>

<template>
  <section class="card website" data-testid="website-panel">
    <div class="row">
      <h3 class="grow">Website</h3>
      <RouterLink to="/templates" class="small">Template catalog</RouterLink>
    </div>
    <p v-if="template.error.value" class="error small">{{ template.error.value }}</p>
    <template v-else-if="template.data.value">
      <p v-if="!template.data.value.selection" class="muted small" data-testid="no-template">
        A template is chosen by the Project Manager with the plan and confirmed by your approval.
      </p>
      <div v-else data-testid="selected-template">
        <p>
          <strong>{{
            template.data.value.template?.name ?? template.data.value.selection.templateId
          }}</strong>
          ·
          <span class="muted small">
            {{ template.data.value.selection.templateId }}@{{
              template.data.value.selection.templateVersion
            }}</span
          >
        </p>
        <p class="small">{{ template.data.value.selection.rationale }}</p>
        <div v-if="template.data.value.scaffold" class="small" data-testid="scaffold">
          Scaffolded at <code>{{ short(template.data.value.scaffold.commit) }}</code> ({{
            template.data.value.scaffold.fileCount
          }}
          files, {{ timeAgo(template.data.value.scaffold.scaffoldedAt) }}).
          <ul v-if="template.data.value.scaffold.checks" class="list compact">
            <li v-for="c in template.data.value.scaffold.checks" :key="c.id">
              <StatusBadge :status="c.status" /> {{ c.title }}
            </li>
          </ul>
        </div>
        <div v-else class="actions">
          <p class="muted small">
            Not scaffolded yet. It happens before the first developer task, or now:
          </p>
          <button type="button" :disabled="busy" data-testid="scaffold-button" @click="scaffold">
            Scaffold and check
          </button>
        </div>
      </div>
    </template>

    <div class="row">
      <h4 class="grow">Deliveries</h4>
      <button
        type="button"
        class="secondary"
        :disabled="busy || building || !template.data.value?.workspaceId"
        data-testid="deliver-button"
        @click="deliver"
      >
        Package main
      </button>
    </div>
    <p class="muted small">
      Task branches are delivered from their task. Packages contain the source, documents, QA
      evidence, check results, and known limitations.
    </p>
    <ul class="list compact" data-testid="deliveries">
      <li v-for="d in deliveries.data.value ?? []" :key="d.id">
        <button type="button" class="link" @click="open(d)">
          {{ d.branch }} @ {{ short(d.head) }}
        </button>
        <StatusBadge :status="d.status" />
        <span v-if="d.checksPassed !== null" class="small muted">
          checks {{ d.checksPassed ? "passed" : "failed" }}</span
        >
        <span class="small muted">{{ timeAgo(d.createdAt) }}</span>
      </li>
      <li v-if="(deliveries.data.value ?? []).length === 0" class="muted small">None yet.</li>
    </ul>

    <article v-if="selected" class="detail" data-testid="delivery-detail">
      <div class="row">
        <h4 class="grow">Delivery {{ selected.branch }} @ {{ short(selected.head) }}</h4>
        <StatusBadge :status="selected.status" />
      </div>
      <p v-if="selected.error" class="error small">{{ selected.error.message }}</p>
      <p v-if="selected.packageArtifactId" class="small">
        <a :href="api.artifactUrl(selected.packageArtifactId)" data-testid="package-link"
          >Download package</a
        >
        <template v-if="selected.previewUrl">
          ·
          <a :href="selected.previewUrl" target="_blank" rel="noopener noreferrer">Open preview</a>
        </template>
      </p>
      <template v-if="selected.report">
        <h5>Baseline checks</h5>
        <ul class="list compact">
          <li v-for="c in selected.report.checks" :key="c.id">
            <StatusBadge :status="c.status" /> {{ c.title }}
            <span v-if="c.reason" class="small muted">{{ c.reason }}</span>
          </li>
          <li v-if="selected.report.checks.length === 0" class="muted small">None defined.</li>
        </ul>
        <p v-if="selected.report.template" class="small">
          Template {{ selected.report.template.id }}@{{ selected.report.template.version }}:
          {{ selected.report.template.files.customized.length }} customized,
          {{ selected.report.template.files.added.length }} added,
          {{ selected.report.template.files.modifiedBase.length }} base file(s) changed.
        </p>
        <h5>Preview</h5>
        <ol class="small">
          <li v-for="(step, i) in selected.report.preview.instructions" :key="i">{{ step }}</li>
        </ol>
        <h5>Known limitations</h5>
        <ul class="small" data-testid="limitations">
          <li v-for="(item, i) in selected.report.knownLimitations" :key="i">{{ item }}</li>
        </ul>
      </template>
    </article>
    <p v-if="error" class="error small" role="alert">{{ error }}</p>
  </section>
</template>
