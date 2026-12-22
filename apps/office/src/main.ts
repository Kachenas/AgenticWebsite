import { createApp } from "vue";

import { onUnauthorized } from "./api/client.js";
import App from "./App.vue";
import { router } from "./router.js";
import { session } from "./state/session.js";
import { disconnect } from "./realtime/socket.js";
import "./styles.css";

// An expired or revoked session sends the user back to sign-in.
onUnauthorized(() => {
  session.current = null;
  disconnect();
  if (router.currentRoute.value.name !== "login") {
    void router.push({ name: "login", query: { next: router.currentRoute.value.fullPath } });
  }
});

createApp(App).use(router).mount("#app");
