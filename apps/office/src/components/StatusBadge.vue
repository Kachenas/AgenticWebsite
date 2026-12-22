<script setup lang="ts">
import { computed } from "vue";

import { label } from "../format.js";

const props = defineProps<{ status: string }>();

const tone = computed(() => {
  const s = props.status;
  if (
    [
      "completed",
      "approved",
      "passed",
      "qa_passed",
      "implemented",
      "verified",
      "ready",
      "online",
      "active",
    ].includes(s)
  )
    return "good";
  if (
    ["failed", "rejected", "escalated", "qa_failed", "cancelled", "offline", "critical"].includes(s)
  )
    return "bad";
  if (
    [
      "waiting",
      "blocked",
      "in_review",
      "needs_review",
      "paused",
      "pending",
      "open",
      "major",
      "connecting",
    ].includes(s)
  )
    return "warn";
  if (
    [
      "running",
      "working",
      "thinking",
      "planning",
      "testing",
      "reviewing",
      "starting",
      "queued",
      "in_progress",
    ].includes(s)
  )
    return "busy";
  return "neutral";
});
</script>

<template>
  <span class="badge" :class="tone" :data-status="status">{{ label(status) }}</span>
</template>
