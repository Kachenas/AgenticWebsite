<script setup lang="ts">
import type { Workspace, WorkspaceDetail } from "@atlas/contracts";
import { ref } from "vue";

import { api } from "../api/endpoints.js";
import { errorMessage, timeAgo } from "../format.js";
import { forProject } from "../state/events.js";
import { session } from "../state/session.js";
import { useLive } from "../state/useLive.js";
import StatusBadge from "./StatusBadge.vue";

const props = defineProps<{ projectId: string }>();

interface Entry {
  workspace: Workspace;
  runtime: WorkspaceDetail["runtime"] | null;
}

// The list is the record; the detail adds live container state. If the container host cannot
// be asked (detail fails), the record is still shown.
const workspaces = useLive<Entry[]>(
  async () => {
    const list = await api.workspaces(props.projectId);
    const details = await Promise.allSettled(list.map((w) => api.workspace(w.id)));
    return list.map((workspace, i) => {
      const detail = details[i];
      return {
        workspace,
        runtime: detail?.status === "fulfilled" ? detail.value.runtime : null,
      };
    });
  },
  { relevant: forProject(props.projectId) },
);

const isOwner = () => session.current?.user.role === "owner";
const canDestroy = (w: Workspace) => w.status !== "destroyed";
// The API deletes files only after the container is gone (ADR-016).
const canPurge = (w: Workspace) =>
  (w.status === "destroyed" || w.status === "failed") && w.filesPurgedAt === null;

const confirmingDestroy = ref<string | null>(null);
const purging = ref<string | null>(null);
const typed = ref("");
const busy = ref(false);
const note = ref<{ id: string; text: string; error: boolean } | null>(null);

async function act(id: string, fn: () => Promise<unknown>, done: string) {
  busy.value = true;
  try {
    await fn();
    note.value = { id, text: done, error: false };
    await workspaces.refresh();
  } catch (e) {
    note.value = { id, text: errorMessage(e), error: true };
  } finally {
    busy.value = false;
  }
}

const destroy = (id: string) => {
  confirmingDestroy.value = null;
  return act(id, () => api.destroyWorkspace(id), "Container removed. The files are kept.");
};
const startPurge = (id: string) => {
  purging.value = id;
  typed.value = "";
};
const purge = (id: string) => {
  const confirm = typed.value.trim();
  purging.value = null;
  typed.value = "";
  return act(id, () => api.purgeWorkspace(id, confirm), "Workspace files deleted.");
};

const size = (bytes: number | null) =>
  bytes === null
    ? "unknown"
    : bytes < 1_048_576
      ? `${String(Math.round(bytes / 1024))} KB`
      : `${(bytes / 1_048_576).toFixed(1)} MB`;
</script>

<template>
  <section class="card" data-testid="workspace-panel">
    <h2>Workspaces</h2>
    <p class="muted small">
      Each project's code is built in an isolated container with no network access. Removing the
      container keeps the files; deleting the files is permanent.
    </p>
    <p v-if="workspaces.error.value" class="error">{{ workspaces.error.value }}</p>
    <p v-else-if="workspaces.data.value?.length === 0" class="muted">
      No workspace yet. One is created when the developer first runs a task or the template is
      scaffolded.
    </p>

    <article
      v-for="{ workspace: w, runtime } in workspaces.data.value ?? []"
      :key="w.id"
      class="defect-card"
      :data-testid="`workspace-${w.id}`"
    >
      <header class="row">
        <code class="grow small">{{ w.id }}</code>
        <StatusBadge :status="w.status" data-testid="workspace-status" />
        <StatusBadge v-if="w.filesPurgedAt" status="files deleted" tone="neutral" />
      </header>
      <p class="small">
        <span class="muted">Container:</span>
        {{ runtime ? runtime.state : "state unavailable" }}
        · <span class="muted">Disk:</span> {{ size(runtime?.diskUsageBytes ?? null) }} of
        {{ w.resourceLimits.diskLimitMb }} MB · <span class="muted">Network:</span>
        {{ w.networkPolicy }} · <span class="muted">Created</span> {{ timeAgo(w.createdAt) }}
      </p>
      <p v-if="w.lastError" class="error small">{{ w.lastError.message }}</p>

      <div class="actions">
        <template v-if="canDestroy(w)">
          <template v-if="confirmingDestroy === w.id">
            <span class="small">Remove the container? Running work must be cancelled first.</span>
            <button
              type="button"
              class="danger"
              :disabled="busy"
              data-testid="confirm-destroy-workspace"
              @click="destroy(w.id)"
            >
              Yes, remove
            </button>
            <button type="button" class="secondary" @click="confirmingDestroy = null">Keep</button>
          </template>
          <button
            v-else
            type="button"
            class="secondary"
            :disabled="busy"
            data-testid="destroy-workspace"
            @click="confirmingDestroy = w.id"
          >
            Remove container
          </button>
        </template>

        <template v-if="canPurge(w) && isOwner()">
          <form
            v-if="purging === w.id"
            class="actions"
            data-testid="purge-form"
            @submit.prevent="purge(w.id)"
          >
            <label class="small" :for="`purge-${w.id}`"
              >This permanently deletes the workspace's files. Type the workspace id to
              confirm.</label
            >
            <input
              :id="`purge-${w.id}`"
              v-model="typed"
              autocomplete="off"
              spellcheck="false"
              data-testid="purge-confirm-input"
            />
            <button
              type="submit"
              class="danger"
              :disabled="busy || typed.trim() !== w.id"
              data-testid="confirm-purge-workspace"
            >
              Delete files
            </button>
            <button type="button" class="secondary" @click="purging = null">Keep files</button>
          </form>
          <button
            v-else
            type="button"
            class="danger"
            :disabled="busy"
            data-testid="purge-workspace"
            @click="startPurge(w.id)"
          >
            Delete files…
          </button>
        </template>
      </div>
      <p v-if="note?.id === w.id" :class="note.error ? 'error small' : 'muted small'" role="status">
        {{ note.text }}
      </p>
    </article>
  </section>
</template>
