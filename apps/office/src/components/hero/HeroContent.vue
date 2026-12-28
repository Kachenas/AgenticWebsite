<script setup lang="ts">
/** The hero's copy: deliberately quiet so the entity stays the centrepiece. */
</script>

<template>
  <div class="hero-copy">
    <p class="hero-eyebrow">Intelligence in motion</p>
    <h1 id="hero-title" class="hero-title">
      <span class="hero-title-strong">Beyond Digital.</span>{{ " " }}
      <span class="hero-title-soft">Into Another Dimension.</span>
    </h1>
    <p class="hero-description">
      An evolving digital presence where intelligence, creativity, and technology converge.
    </p>
    <div class="hero-actions">
      <RouterLink to="/office" class="hero-cta" data-testid="hero-cta">
        Explore the Experience
        <span class="hero-cta-arrow" aria-hidden="true" />
      </RouterLink>
      <RouterLink to="/" class="hero-secondary">Go to projects</RouterLink>
    </div>
  </div>
</template>
