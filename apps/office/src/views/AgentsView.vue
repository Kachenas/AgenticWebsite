<script setup lang="ts">
import { TERMINAL_AGENT_STATUSES, type AgentRun, type AgentSummary } from "@atlas/contracts";
import { computed, ref } from "vue";

import { api } from "../api/endpoints.js";
import StatusBadge from "../components/StatusBadge.vue";
import { label, timeAgo } from "../format.js";
import { useLive } from "../state/useLive.js";

/** Each agent's status is derived from persisted runs: its latest unfinished run, else idle. */
const directory = useLive(
  async () => {
    const agents = await api.agents();
    const runs = await Promise.all(agents.map((a) => api.agentRuns(a.key)));
    return agents.map((agent, i) => ({ agent, runs: runs[i] ?? [] }));
  },
  { relevant: (e) => e.stream === "agent" },
);

const selectedKey = ref<string | null>(null);
const selected = computed(
  () => directory.data.value?.find((d) => d.agent.key === selectedKey.value) ?? null,
);

function statusOf(runs: AgentRun[]): string {
  const active = runs.find(
    (r) => !(TERMINAL_AGENT_STATUSES as readonly string[]).includes(r.status),
  );
  return active?.status ?? "idle";
}
function tools(agent: AgentSummary): string {
  return agent.allowedTools.join(", ") || "none";
}
</script>

<template>
  <section class="split">
    <div>
      <h1>Agents</h1>
      <p v-if="directory.loading.value" class="muted">Loading…</p>
      <ul class="list">
        <li
          v-for="{ agent, runs } in directory.data.value ?? []"
          :key="agent.key"
          class="card row clickable"
          :class="{ selected: agent.key === selectedKey }"
          :data-testid="`agent-${agent.key}`"
          @click="selectedKey = agent.key"
        >
          <strong class="grow">{{ agent.displayName }}</strong>
          <span v-if="!agent.executionEnabled" class="muted small">not executable yet</span>
          <StatusBadge :status="statusOf(runs)" />
        </li>
      </ul>
    </div>
    <aside v-if="selected" class="card detail">
      <h2>{{ selected.agent.displayName }}</h2>
      <p>{{ selected.agent.role }}</p>
      <dl>
        <dt>Model</dt>
        <dd>{{ selected.agent.provider }} · {{ selected.agent.model }}</dd>
        <dt>Prompt</dt>
        <dd>{{ selected.agent.promptVersion }}</dd>
        <dt>Can modify source</dt>
        <dd>{{ selected.agent.canModifySource ? "yes (scoped)" : "no" }}</dd>
        <dt>Tools</dt>
        <dd class="small">{{ tools(selected.agent) }}</dd>
        <dt>Limits</dt>
        <dd class="small">
          {{ selected.agent.limits.maxIterations }} iterations ·
          {{ selected.agent.limits.maxToolCalls }} tool calls ·
          {{ selected.agent.limits.timeoutSeconds }} s
        </dd>
      </dl>
      <h3>Recent runs</h3>
      <p v-if="selected.runs.length === 0" class="muted">No runs yet.</p>
      <ul class="list compact">
        <li v-for="run in selected.runs" :key="run.id" class="row">
          <StatusBadge :status="run.status" />
          <span v-if="run.outcome" class="small">{{ label(run.outcome) }}</span>
          <RouterLink
            class="grow small"
            :to="{ name: 'project', params: { projectId: run.projectId } }"
            >project</RouterLink
          >
          <RouterLink
            class="small"
            :to="{ name: 'run', params: { runId: run.id } }"
            :data-testid="`run-link-${run.id}`"
            >{{ timeAgo(run.createdAt) }}</RouterLink
          >
        </li>
      </ul>
    </aside>
  </section>
</template>
