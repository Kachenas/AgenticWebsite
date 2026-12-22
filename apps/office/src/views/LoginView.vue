<script setup lang="ts">
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";

import { errorMessage } from "../format.js";
import { signIn } from "../state/session.js";

const route = useRoute();
const router = useRouter();
const token = ref("");
const error = ref<string | null>(null);
const busy = ref(false);

async function submit() {
  busy.value = true;
  error.value = null;
  try {
    await signIn(token.value);
    token.value = "";
    const next =
      typeof route.query["next"] === "string" && route.query["next"].startsWith("/")
        ? route.query["next"]
        : "/";
    await router.push(next);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="login card">
    <h1>Atlas Office</h1>
    <p class="muted">
      Sign in with the access token from your <code>.env</code> (<code>ATLAS_ACCESS_TOKEN</code>).
    </p>
    <form @submit.prevent="submit">
      <label for="token">Access token</label>
      <input id="token" v-model="token" type="password" autocomplete="current-password" required />
      <button type="submit" :disabled="busy || token.length === 0">Sign in</button>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
    </form>
  </section>
</template>
