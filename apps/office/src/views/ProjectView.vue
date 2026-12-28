<script setup lang="ts">
import { ref } from "vue";

import { api } from "../api/endpoints.js";
import ActivityTimeline from "../components/ActivityTimeline.vue";
import ArtifactGrid from "../components/ArtifactGrid.vue";
import BudgetPanel from "../components/monitoring/BudgetPanel.vue";
import WebsitePanel from "../components/factory/WebsitePanel.vue";
import StatusBadge from "../components/StatusBadge.vue";
import TaskBoard from "../components/TaskBoard.vue";
import TaskDetail from "../components/TaskDetail.vue";
import WorkflowPanel from "../components/WorkflowPanel.vue";
import WorkspacePanel from "../components/WorkspacePanel.vue";
import { forProject } from "../state/events.js";
import { useLive } from "../state/useLive.js";

const props = defineProps<{ projectId: string }>();
type Tab = "overview" | "tasks" | "activity" | "artifacts" | "workspace";
const tab = ref<Tab>("overview");
const selectedTask = ref<string | null>(null);
const project = useLive(() => api.project(props.projectId), {
  relevant: forProject(props.projectId),
});
const TABS: Tab[] = ["overview", "tasks", "activity", "artifacts", "workspace"];
</script>

<template>
  <section>
    <p v-if="project.error.value" class="error">{{ project.error.value }}</p>
    <header v-if="project.data.value" class="row">
      <h1 class="grow">{{ project.data.value.name }}</h1>
      <StatusBadge :status="project.data.value.status" data-testid="project-status" />
    </header>
    <nav class="tabs" role="tablist">
      <button
        v-for="t in TABS"
        :key="t"
        type="button"
        role="tab"
        :aria-selected="tab === t"
        :class="{ active: tab === t }"
        @click="tab = t"
      >
        {{ t }}
      </button>
    </nav>
    <template v-if="tab === 'overview'">
      <WorkflowPanel :project-id="projectId" @plan-approved="tab = 'tasks'" />
      <WebsitePanel :project-id="projectId" />
      <BudgetPanel :project-id="projectId" />
    </template>
    <div v-else-if="tab === 'tasks'" class="split">
      <TaskBoard
        :project-id="projectId"
        :selected-id="selectedTask"
        @select="selectedTask = $event"
      />
      <TaskDetail
        v-if="selectedTask"
        :key="selectedTask"
        :task-id="selectedTask"
        :project-id="projectId"
      />
    </div>
    <ActivityTimeline v-else-if="tab === 'activity'" :project-id="projectId" />
    <WorkspacePanel v-else-if="tab === 'workspace'" :project-id="projectId" />
    <ArtifactGrid v-else :project-id="projectId" />
  </section>
</template>
