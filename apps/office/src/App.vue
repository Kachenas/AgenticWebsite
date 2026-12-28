<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";

import StatusBadge from "./components/StatusBadge.vue";
import { connection } from "./realtime/socket.js";
import { session, signOut } from "./state/session.js";

const router = useRouter();
const route = useRoute();
/** Full-bleed pages (the hero) get a transparent, overlaid top bar and no page padding. */
const immersive = computed(() => route.meta["immersive"] === true);

async function leave() {
  await signOut();
  await router.push({ name: "login" });
}
</script>

<template>
  <div class="shell" :class="{ 'shell-immersive': immersive }">
    <header v-if="session.current" class="topbar">
      <RouterLink :to="{ name: 'hero' }" class="brand" data-testid="brand">Atlas Office</RouterLink>
      <nav>
        <RouterLink to="/">Projects</RouterLink>
        <RouterLink to="/approvals">Approvals</RouterLink>
        <RouterLink to="/agents">Agents</RouterLink>
        <RouterLink to="/office">Office</RouterLink>
        <RouterLink to="/templates">Templates</RouterLink>
        <RouterLink to="/monitoring">Monitoring</RouterLink>
        <RouterLink to="/workers">Workers</RouterLink>
      </nav>
      <div class="spacer" />
      <span class="muted" title="Live updates"
        >Live: <StatusBadge :status="connection.state" data-testid="connection"
      /></span>
      <button class="link" type="button" @click="leave">Sign out</button>
    </header>
    <main>
      <RouterView />
    </main>
  </div>
</template>
