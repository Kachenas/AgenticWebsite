<script setup lang="ts">
import { computed } from "vue";

import { label, timeAgo } from "../../format.js";
import { roomById } from "../../office3d/layout.js";
import type { AgentPresence } from "../../office3d/presence.js";
import StatusBadge from "../StatusBadge.vue";

/** Selected agent: everything shown comes from the persisted agent, run, and task records. */
const props = defineProps<{ presence: AgentPresence }>();
defineEmits<{ close: [] }>();

const room = computed(() => (props.presence.roomId ? roomById(props.presence.roomId).name : null));
const tokens = computed(() => {
  const usage = props.presence.run?.usage;
  return usage ? usage.inputTokens + usage.outputTokens : 0;
});
</script>

<template>
  <aside
    class="card detail agent-profile"
    data-testid="agent-profile"
    :data-agent="presence.agent.key"
    :aria-label="`${presence.agent.displayName} profile`"
  >
    <div class="row">
      <h2 class="grow">{{ presence.agent.displayName }}</h2>
      <button type="button" class="link" aria-label="Close profile" @click="$emit('close')">
        Close
      </button>
    </div>
    <p class="row">
      <StatusBadge :status="presence.status" :tone="presence.tone" />
      <span class="muted small">{{ presence.reason }}</span>
    </p>
    <p class="small">{{ presence.agent.role }}</p>
    <dl>
      <dt>Room</dt>
      <dd>{{ room ?? "not placed" }}</dd>
      <dt>Model</dt>
      <dd>{{ presence.agent.provider }} · {{ presence.agent.model }}</dd>
    </dl>

    <h3>Current task</h3>
    <div v-if="presence.task" data-testid="profile-task">
      <p class="row">
        <strong class="grow">{{ presence.task.title }}</strong>
        <StatusBadge :status="presence.task.status" />
      </p>
      <RouterLink :to="{ name: 'project', params: { projectId: presence.task.projectId } }"
        >Open project</RouterLink
      >
    </div>
    <p v-else-if="presence.run && presence.run.taskId === null" class="small">
      Project planning (no task).
    </p>
    <p v-else class="muted small">No task in progress.</p>

    <template v-if="presence.run">
      <h3>Run</h3>
      <dl data-testid="profile-run" :data-run="presence.run.id">
        <dt>Status</dt>
        <dd>
          <StatusBadge :status="presence.run.status" />
          <span v-if="presence.run.outcome" class="small"> {{ label(presence.run.outcome) }}</span>
        </dd>
        <dt>Started</dt>
        <dd>{{ presence.run.startedAt ? timeAgo(presence.run.startedAt) : "not yet" }}</dd>
        <dt>Prompt</dt>
        <dd>{{ presence.run.promptVersion ?? "—" }}</dd>
        <dt>Tokens</dt>
        <dd>{{ tokens.toLocaleString() }}</dd>
        <dt>Project</dt>
        <dd>
          <RouterLink :to="{ name: 'project', params: { projectId: presence.run.projectId } }"
            >open</RouterLink
          >
        </dd>
      </dl>
      <p v-if="presence.activeRunCount > 1" class="muted small">
        {{ presence.activeRunCount }} unfinished runs; showing the newest.
      </p>
    </template>

    <h3>Recent runs</h3>
    <p v-if="presence.recentRuns.length === 0" class="muted small">No runs yet.</p>
    <ul class="list compact">
      <li v-for="r in presence.recentRuns" :key="r.id" class="row">
        <StatusBadge :status="r.status" />
        <span v-if="r.outcome" class="small grow">{{ label(r.outcome) }}</span>
        <span v-else class="grow" />
        <span class="muted small">{{ timeAgo(r.createdAt) }}</span>
      </li>
    </ul>
    <p class="small"><RouterLink to="/agents">Agent directory</RouterLink></p>
  </aside>
</template>
