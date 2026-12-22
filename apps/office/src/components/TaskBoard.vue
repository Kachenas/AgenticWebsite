<script setup lang="ts">
import type { Task, TaskStatus } from "@atlas/contracts";
import { computed, reactive, ref } from "vue";

import { api } from "../api/endpoints.js";
import { errorMessage, label } from "../format.js";
import { forProject } from "../state/events.js";
import { useLive } from "../state/useLive.js";
import StatusBadge from "./StatusBadge.vue";

const props = defineProps<{ projectId: string; selectedId: string | null }>();
const emit = defineEmits<{ select: [taskId: string] }>();

const tasks = useLive(() => api.tasks(props.projectId), { relevant: forProject(props.projectId) });

const COLUMNS: { title: string; statuses: TaskStatus[] }[] = [
  { title: "Planned", statuses: ["pending", "ready"] },
  { title: "In progress", statuses: ["in_progress"] },
  { title: "In review", statuses: ["in_review"] },
  { title: "Blocked", statuses: ["blocked", "failed"] },
  { title: "Done", statuses: ["completed", "cancelled"] },
];
const columns = computed(() =>
  COLUMNS.map((c) => ({
    ...c,
    tasks: (tasks.data.value ?? []).filter((t) => c.statuses.includes(t.status)),
  })),
);

const autoFix = reactive<Record<string, boolean>>({});
const busy = ref<string | null>(null);
const error = ref<string | null>(null);

const canExecute = (t: Task) =>
  t.status === "ready" && t.owner?.agentKey === "full-stack-developer";
const canVerify = (t: Task) => t.status === "in_review" && t.kind === "work";

async function run(taskId: string, fn: () => Promise<unknown>) {
  busy.value = taskId;
  error.value = null;
  try {
    await fn();
    await tasks.refresh();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <section>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="tasks.data.value?.length === 0" class="muted">
      No tasks yet: they are created when you approve the plan.
    </p>
    <div class="board">
      <div v-for="column in columns" :key="column.title" class="column">
        <h3>
          {{ column.title }} <span class="muted small">{{ column.tasks.length }}</span>
        </h3>
        <article
          v-for="task in column.tasks"
          :key="task.id"
          class="card task clickable"
          :class="{ selected: task.id === selectedId, defect: task.kind === 'defect' }"
          :data-testid="`task-${task.planKey ?? task.id}`"
          @click="emit('select', task.id)"
        >
          <header class="row">
            <strong class="grow">{{ task.planKey }}</strong>
            <span v-if="task.kind === 'defect'" class="badge bad">defect</span>
            <StatusBadge :status="task.status" />
          </header>
          <p>{{ task.title }}</p>
          <p class="muted small">{{ task.owner ? label(task.owner.agentKey) : "unassigned" }}</p>
          <div class="actions" @click.stop>
            <button
              v-if="canExecute(task)"
              type="button"
              :disabled="busy === task.id"
              @click="run(task.id, () => api.execute(task.id))"
            >
              Run developer
            </button>
            <template v-if="canVerify(task)">
              <label class="small"
                ><input v-model="autoFix[task.id]" type="checkbox" /> auto-fix</label
              >
              <button
                type="button"
                :disabled="busy === task.id"
                @click="run(task.id, () => api.verify(task.id, autoFix[task.id] ?? false))"
              >
                Run QA
              </button>
            </template>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>
