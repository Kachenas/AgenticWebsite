import { createRouter, createWebHistory } from "vue-router";

import { session, loadSession } from "./state/session.js";
import AgentsView from "./views/AgentsView.vue";
import ApprovalsView from "./views/ApprovalsView.vue";
import LoginView from "./views/LoginView.vue";
import MonitoringView from "./views/MonitoringView.vue";
import ProjectView from "./views/ProjectView.vue";
import ProjectsView from "./views/ProjectsView.vue";
import RunView from "./views/RunView.vue";
import TemplatesView from "./views/TemplatesView.vue";
import TraceView from "./views/TraceView.vue";
import WorkersView from "./views/WorkersView.vue";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/login", name: "login", component: LoginView, meta: { public: true } },
    { path: "/", name: "projects", component: ProjectsView },
    // Landing reached from the "Atlas Office" brand. Lazy: three.js never delays the dashboard.
    {
      path: "/home",
      name: "hero",
      component: () => import("./views/HeroView.vue"),
      meta: { immersive: true },
    },
    { path: "/projects/:projectId", name: "project", component: ProjectView, props: true },
    { path: "/approvals", name: "approvals", component: ApprovalsView },
    { path: "/agents", name: "agents", component: AgentsView },
    // Lazy: the office (and three.js inside it) never delays the rest of the dashboard.
    { path: "/office", name: "office", component: () => import("./views/OfficeView.vue") },
    { path: "/monitoring", name: "monitoring", component: MonitoringView },
    { path: "/templates", name: "templates", component: TemplatesView },
    { path: "/workers", name: "workers", component: WorkersView },
    { path: "/runs/:runId", name: "run", component: RunView, props: true },
    { path: "/traces/:traceId", name: "trace", component: TraceView, props: true },
    { path: "/tasks/:taskId/trace", name: "task-trace", component: TraceView, props: true },
  ],
});

router.beforeEach(async (to) => {
  if (!session.checked) await loadSession();
  if (to.meta["public"] === true) return true;
  return session.current ? true : { name: "login", query: { next: to.fullPath } };
});
