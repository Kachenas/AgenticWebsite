<script setup lang="ts">
import { computed } from "vue";

import { label, statusTone, type Tone } from "../format.js";

/** `tone` overrides the colour derived from the status (e.g. a role that is not run yet). */
const props = defineProps<{ status: string; tone?: Tone }>();

const tone = computed(() => props.tone ?? statusTone(props.status));
</script>

<template>
  <span class="badge" :class="tone" :data-status="status">{{ label(status) }}</span>
</template>
