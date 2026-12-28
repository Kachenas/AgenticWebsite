<script setup lang="ts">
import { useRouter } from "vue-router";

import StatusBadge from "./components/StatusBadge.vue";
import { connection } from "./realtime/socket.js";
import { session, signOut } from "./state/session.js";

const router = useRouter();

async function leave() {
  await signOut();
  await router.push({ name: "login" });
}
</script>

<template>
  <div class="shell">
    <header v-if="session.current" class="topbar">
      <RouterLink to="/" class="brand">Atlas Office</RouterLink>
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
