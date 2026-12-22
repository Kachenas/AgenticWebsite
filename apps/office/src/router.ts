import { createRouter, createWebHistory } from "vue-router";

import { session, loadSession } from "./state/session.js";
import AgentsView from "./views/AgentsView.vue";
import ApprovalsView from "./views/ApprovalsView.vue";
import LoginView from "./views/LoginView.vue";
import ProjectView from "./views/ProjectView.vue";
import ProjectsView from "./views/ProjectsView.vue";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/login", name: "login", component: LoginView, meta: { public: true } },
    { path: "/", name: "projects", component: ProjectsView },
    { path: "/projects/:projectId", name: "project", component: ProjectView, props: true },
    { path: "/approvals", name: "approvals", component: ApprovalsView },
    { path: "/agents", name: "agents", component: AgentsView },
    // Lazy: the office (and three.js inside it) never delays the rest of the dashboard.
    { path: "/office", name: "office", component: () => import("./views/OfficeView.vue") },
  ],
});

router.beforeEach(async (to) => {
  if (!session.checked) await loadSession();
  if (to.meta["public"] === true) return true;
  return session.current ? true : { name: "login", query: { next: to.fullPath } };
});
