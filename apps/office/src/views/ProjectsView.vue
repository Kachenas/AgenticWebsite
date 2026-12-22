<script setup lang="ts">
import { ref } from "vue";
import { useRouter } from "vue-router";

import { api } from "../api/endpoints.js";
import StatusBadge from "../components/StatusBadge.vue";
import { errorMessage, timeAgo } from "../format.js";
import { useLive } from "../state/useLive.js";

const router = useRouter();
const projects = useLive(() => api.projects());
const name = ref("");
const description = ref("");
const error = ref<string | null>(null);
const busy = ref(false);

async function create() {
  busy.value = true;
  error.value = null;
  try {
    const project = await api.createProject(
      name.value.trim(),
      description.value.trim() || undefined,
    );
    name.value = "";
    description.value = "";
    await router.push({ name: "project", params: { projectId: project.id } });
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section>
    <h1>Projects</h1>
    <form class="card inline-form" @submit.prevent="create">
      <input
        v-model="name"
        placeholder="New project name"
        aria-label="Project name"
        required
        maxlength="200"
      />
      <input
        v-model="description"
        placeholder="Short description (optional)"
        aria-label="Project description"
        maxlength="2000"
      />
      <button type="submit" :disabled="busy || name.trim().length === 0">Create project</button>
    </form>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="projects.error.value" class="error">{{ projects.error.value }}</p>
    <p v-else-if="projects.loading.value" class="muted">Loading…</p>
    <p v-else-if="projects.data.value?.length === 0" class="muted">
      No projects yet. Create one to submit a website brief.
    </p>
    <ul class="list">
      <li v-for="project in projects.data.value ?? []" :key="project.id" class="card row">
        <RouterLink :to="{ name: 'project', params: { projectId: project.id } }" class="grow">
          <strong>{{ project.name }}</strong>
          <span class="muted"> · {{ project.description ?? "No description" }}</span>
        </RouterLink>
        <StatusBadge :status="project.status" />
        <span class="muted small">{{ timeAgo(project.createdAt) }}</span>
      </li>
    </ul>
  </section>
</template>
