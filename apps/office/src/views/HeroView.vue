<script setup lang="ts">
import { computed, ref } from "vue";
import { useRoute } from "vue-router";

import HeroContent from "../components/hero/HeroContent.vue";
import HolographicCharacter from "../components/hero/HolographicCharacter.vue";

/** Atlas Office landing: the holographic entity with the copy. `?perf` shows frame stats. */
const route = useRoute();
const showPerf = computed(() => "perf" in route.query);
const fixed = computed(() => "fixed" in route.query);
/** `?tier=high|medium|low` overrides the automatic quality choice (for comparing on a device). */
const tier = computed(() => {
  const value = route.query["tier"];
  return value === "high" || value === "medium" || value === "low" ? value : undefined;
});
const state = ref<"loading" | "ready" | "failed">("loading");
</script>

<template>
  <section class="hero" aria-labelledby="hero-title" :data-state="state" data-testid="hero">
    <HolographicCharacter
      class="hero-stage"
      :show-perf="showPerf"
      :tier="tier"
      :fixed="fixed"
      @state="state = $event"
    />
    <div class="hero-veil" aria-hidden="true" />
    <div class="hero-content">
      <HeroContent />
    </div>
    <p class="hero-hint" aria-hidden="true">
      <span class="hero-hint-dot" />
      {{
        state === "failed"
          ? "3D view unavailable on this device"
          : "Move across the entity · click to send a pulse"
      }}
    </p>
  </section>
</template>
