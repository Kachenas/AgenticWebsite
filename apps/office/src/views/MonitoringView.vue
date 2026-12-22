<script setup lang="ts">
import type { EvaluationRun } from "@atlas/contracts";
import { computed, onMounted, onUnmounted, ref } from "vue";

import { api } from "../api/endpoints.js";
import StatusBadge from "../components/StatusBadge.vue";
import { label, timeAgo } from "../format.js";
import { useLive } from "../state/useLive.js";

/**
 * Monitoring (Phase 9, ADR-014): component heartbeats, the work queue, stuck runs, agent and
 * tool statistics, spend against budgets, recent traces, and evaluation results. Everything is
 * read from the API; heartbeat staleness changes without events, so the view also refreshes
 * on a timer.
 */
const windowHours = ref(24);
const overview = useLive(() => api.monitoring(windowHours.value), { debounceMs: 1_000 });
const evaluations = useLive(() => api.evaluations(), { relevant: () => false });
let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  timer = setInterval(() => void overview.refresh(), 15_000);
});
onUnmounted(() => {
  if (timer) clearInterval(timer);
});

/** Latest run per suite, plus whether it matches the previous run (repeatability). */
const latestEvaluations = computed(() => {
  const bySuite = new Map<string, EvaluationRun[]>();
  for (const run of evaluations.data.value ?? []) {
    const list = bySuite.get(run.suite) ?? [];
    list.push(run);
    bySuite.set(run.suite, list);
  }
  return [...bySuite.values()].map(([latest, previous]) => ({
    run: latest,
    repeatable: previous ? previous.fingerprint === latest?.fingerprint : null,
  }));
});
const usd = (v: number) => `$${v.toFixed(2)}`;
const ms = (v: number | null) =>
  v === null ? "—" : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${String(v)} ms`;
const minutes = (v: number) => `${String(Math.round(v / 60_000))} min`;
const failures = (byStatus: Record<string, number>) => byStatus["failed"] ?? 0;
function changeWindow(hours: number) {
  windowHours.value = hours;
  void overview.refresh();
}
</script>

<template>
  <section class="monitoring">
    <div class="row">
      <h1 class="grow">Monitoring</h1>
      <div class="tabs" role="group" aria-label="Time window">
        <button
          v-for="h in [1, 24, 168]"
          :key="h"
          type="button"
          :class="{ active: windowHours === h }"
          :aria-pressed="windowHours === h"
          @click="changeWindow(h)"
        >
          {{ h === 168 ? "7 days" : `${h} h` }}
        </button>
      </div>
    </div>
    <p v-if="overview.error.value" class="error" role="alert">{{ overview.error.value }}</p>
    <p v-if="overview.loading.value" class="muted">Loading…</p>

    <template v-if="overview.data.value">
      <div class="monitor-grid">
        <section class="card" data-testid="components">
          <h2>Components</h2>
          <p v-if="overview.data.value.components.length === 0" class="muted small">
            No heartbeats in this window.
          </p>
          <table class="table small">
            <thead>
              <tr>
                <th>Component</th>
                <th>Status</th>
                <th>Last beat</th>
                <th>Instance</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="c in overview.data.value.components"
                :key="`${c.component}-${c.instanceId}`"
                :data-component="c.component"
                :data-freshness="c.freshness"
              >
                <td>{{ label(c.component) }}</td>
                <td>
                  <StatusBadge :status="c.freshness === 'stale' ? 'stale' : c.status" />
                  <span v-if="typeof c.details['error'] === 'string'" class="error">
                    {{ c.details["error"] }}</span
                  >
                </td>
                <td>{{ timeAgo(c.beatAt) }}</td>
                <td class="muted">{{ c.host }} · {{ c.instanceId.slice(0, 8) }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section class="card" data-testid="queue">
          <h2>Work in progress</h2>
          <dl class="stats">
            <dt>Active runs</dt>
            <dd>{{ overview.data.value.queue.activeRuns }}</dd>
            <dt>Queued runs</dt>
            <dd>
              {{ overview.data.value.queue.queuedRuns }}
              <span v-if="overview.data.value.queue.oldestQueuedAt" class="muted small"
                >oldest {{ timeAgo(overview.data.value.queue.oldestQueuedAt) }}</span
              >
            </dd>
            <dt>Running workflows</dt>
            <dd>{{ overview.data.value.queue.runningWorkflows }}</dd>
            <dt>Waiting for you</dt>
            <dd>
              {{ overview.data.value.queue.waitingWorkflows }}
              <span v-if="overview.data.value.queue.oldestWaitingWorkflowAt" class="muted small"
                >oldest {{ timeAgo(overview.data.value.queue.oldestWaitingWorkflowAt) }}</span
              >
            </dd>
          </dl>
          <h3>Stuck runs</h3>
          <p
            v-if="overview.data.value.runHealth.length === 0"
            class="muted small"
            data-testid="no-stuck"
          >
            None.
          </p>
          <ul class="list compact" data-testid="stuck-runs">
            <li v-for="r in overview.data.value.runHealth" :key="r.runId" class="row small">
              <StatusBadge :status="r.reason" />
              <span class="grow">{{ label(r.agentKey) }} · {{ label(r.status) }}</span>
              <span class="muted">idle {{ minutes(r.idleMs) }}</span>
              <RouterLink :to="{ name: 'project', params: { projectId: r.projectId } }"
                >project</RouterLink
              >
              <RouterLink v-if="r.traceId" :to="{ name: 'trace', params: { traceId: r.traceId } }"
                >trace</RouterLink
              >
            </li>
          </ul>
        </section>
      </div>

      <section class="card" data-testid="agent-stats">
        <h2>Agent runs ({{ overview.data.value.windowHours }} h)</h2>
        <p v-if="overview.data.value.agents.length === 0" class="muted small">No runs.</p>
        <table v-else class="table small">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Runs</th>
              <th>Failed</th>
              <th>p50</th>
              <th>p95</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in overview.data.value.agents" :key="a.agentKey">
              <td>{{ label(a.agentKey) }}</td>
              <td>{{ a.total }}</td>
              <td :class="{ error: failures(a.byStatus) > 0 }">{{ failures(a.byStatus) }}</td>
              <td>{{ ms(a.p50Ms) }}</td>
              <td>{{ ms(a.p95Ms) }}</td>
            </tr>
          </tbody>
        </table>
        <h3>Tool calls</h3>
        <p v-if="overview.data.value.tools.length === 0" class="muted small">No tool calls.</p>
        <table v-else class="table small">
          <thead>
            <tr>
              <th>Tool</th>
              <th>Calls</th>
              <th>Failed</th>
              <th>Denied</th>
              <th>p95</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="t in overview.data.value.tools" :key="t.toolName">
              <td>{{ t.toolName }}</td>
              <td>{{ t.total }}</td>
              <td :class="{ error: t.failed > 0 }">{{ t.failed }}</td>
              <td>{{ t.denied }}</td>
              <td>{{ ms(t.p95Ms) }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="card" data-testid="spend">
        <h2>Spend and budgets</h2>
        <table class="table small">
          <thead>
            <tr>
              <th>Project</th>
              <th>Spent</th>
              <th>Budget</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in overview.data.value.spend.projects" :key="p.projectId">
              <td>
                <RouterLink :to="{ name: 'project', params: { projectId: p.projectId } }">{{
                  p.projectName
                }}</RouterLink>
              </td>
              <td>
                {{ usd(p.spentUsd) }}
                <span v-if="p.unpricedCalls" class="muted">+{{ p.unpricedCalls }} unpriced</span>
              </td>
              <td>
                {{ usd(p.limitUsd) }} <span class="muted">({{ p.source }})</span>
              </td>
              <td>
                <StatusBadge
                  :status="p.exhausted ? 'exhausted' : p.warning ? 'warning' : 'ok'"
                  :tone="p.exhausted ? 'bad' : p.warning ? 'warn' : 'good'"
                />
              </td>
            </tr>
          </tbody>
        </table>
        <h3>By agent and model ({{ overview.data.value.windowHours }} h)</h3>
        <p v-if="overview.data.value.spend.breakdown.length === 0" class="muted small">
          No model usage in this window.
        </p>
        <table v-else class="table small">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Model</th>
              <th>Calls</th>
              <th>Tokens in / out</th>
              <th>Cost</th>
              <th>Pricing</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="b in overview.data.value.spend.breakdown"
              :key="`${b.agentKey}-${b.model}-${b.pricingVersion}`"
            >
              <td>{{ label(b.agentKey) }}</td>
              <td>{{ b.provider }} · {{ b.model }}</td>
              <td>{{ b.calls }}</td>
              <td>{{ b.inputTokens.toLocaleString() }} / {{ b.outputTokens.toLocaleString() }}</td>
              <td>{{ usd(b.costUsd) }}</td>
              <td class="muted">{{ b.pricingVersion }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <div class="monitor-grid">
        <section class="card" data-testid="recent-traces">
          <h2>Recent traces</h2>
          <p class="muted small">
            Stored locally for {{ overview.data.value.telemetry.spanRetentionDays }} days<template
              v-if="overview.data.value.telemetry.otlpExport"
              >; also exported over OTLP</template
            ><template v-if="overview.data.value.telemetry.langsmith"
              >; LangSmith tracing is on</template
            >.
          </p>
          <ul class="list compact">
            <li v-for="t in overview.data.value.recentTraces" :key="t.traceId" class="row small">
              <RouterLink class="grow" :to="{ name: 'trace', params: { traceId: t.traceId } }">{{
                t.rootName
              }}</RouterLink>
              <span v-if="t.errorCount" class="error">{{ t.errorCount }} error(s)</span>
              <span class="muted"
                >{{ t.spanCount }} spans · {{ ms(Math.round(t.durationMs)) }}</span
              >
              <span class="muted">{{ timeAgo(t.startedAt) }}</span>
            </li>
          </ul>
        </section>

        <section class="card" data-testid="evaluations">
          <h2>Agent evaluations</h2>
          <p v-if="latestEvaluations.length === 0" class="muted small">
            No evaluation runs stored yet. Run <code>pnpm eval</code>.
          </p>
          <ul class="list compact">
            <li v-for="{ run, repeatable } in latestEvaluations" :key="run?.id" class="small">
              <template v-if="run">
                <div class="row">
                  <strong class="grow">{{ run.suite }}</strong>
                  <StatusBadge
                    :status="`${run.passedCount}/${run.caseCount} passed`"
                    :tone="run.passedCount === run.caseCount ? 'good' : 'bad'"
                  />
                </div>
                <span class="muted"
                  >{{ run.mode }} · prompt {{ run.promptVersion }} · dataset
                  {{ run.datasetVersion }} · {{ timeAgo(run.createdAt) }}</span
                >
                <span v-if="repeatable !== null" :class="repeatable ? 'good-text' : 'error'">
                  ·
                  {{
                    repeatable ? "same result as the previous run" : "differs from the previous run"
                  }}</span
                >
              </template>
            </li>
          </ul>
        </section>
      </div>
    </template>
  </section>
</template>
