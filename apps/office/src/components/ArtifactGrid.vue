<script setup lang="ts">
import { api } from "../api/endpoints.js";
import { timeAgo } from "../format.js";
import { forProject } from "../state/events.js";
import { useLive } from "../state/useLive.js";

const props = defineProps<{ projectId: string }>();
const artifacts = useLive(() => api.artifacts(props.projectId), {
  relevant: forProject(props.projectId),
});
</script>

<template>
  <section class="card">
    <h2>Artifacts</h2>
    <p v-if="artifacts.data.value?.length === 0" class="muted">
      QA screenshots and traces appear here.
    </p>
    <div class="grid">
      <figure v-for="a in artifacts.data.value ?? []" :key="a.id">
        <a :href="api.artifactUrl(a.id)" target="_blank" rel="noopener noreferrer">
          <img
            v-if="a.contentType === 'image/png'"
            :src="api.artifactUrl(a.id)"
            :alt="a.name"
            loading="lazy"
          />
          <span v-else class="file">{{ a.name }}</span>
        </a>
        <figcaption class="small">
          {{ a.name }} <span class="muted">· {{ timeAgo(a.createdAt) }}</span>
        </figcaption>
      </figure>
    </div>
  </section>
</template>
