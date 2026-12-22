<script setup lang="ts">
import { api } from "../api/endpoints.js";
import { label } from "../format.js";
import { useLive } from "../state/useLive.js";
import StatusBadge from "../components/StatusBadge.vue";

/** Website template catalog (ADR-015): what each template offers and whether it can be used. */
const templates = useLive(() => api.templates());
</script>

<template>
  <section>
    <h1>Templates</h1>
    <p class="muted">
      Website templates in this Atlas installation. The Project Manager chooses from the selectable
      ones: approved, and buildable in the workspace without network access.
    </p>
    <p v-if="templates.error.value" class="error">{{ templates.error.value }}</p>
    <div class="template-grid">
      <article
        v-for="t in templates.data.value ?? []"
        :key="t.id"
        class="card"
        :data-testid="`template-${t.id}`"
      >
        <div class="row">
          <h3 class="grow">{{ t.name }}</h3>
          <StatusBadge :status="t.status" />
          <StatusBadge
            :status="t.selectable ? 'selectable' : 'unavailable'"
            :tone="t.selectable ? 'good' : 'neutral'"
          />
        </div>
        <p class="small muted">{{ t.id }}@{{ t.version }} · {{ t.fileCount }} files</p>
        <p>{{ t.description }}</p>
        <p class="small">
          <strong>Stack:</strong> {{ t.stack.frontend
          }}<template v-if="t.stack.backend"> + {{ t.stack.backend }}</template>
        </p>
        <p class="small">
          <strong>Capabilities:</strong> {{ t.capabilities.map(label).join(", ") }}
        </p>
        <p class="small"><strong>Good for:</strong> {{ t.suitableFor.join("; ") }}</p>
        <p v-if="t.notSuitableFor.length > 0" class="small">
          <strong>Not for:</strong> {{ t.notSuitableFor.join("; ") }}
        </p>
        <p class="small"><strong>Checks:</strong> {{ t.checks.map((c) => c.title).join("; ") }}</p>
        <ul v-if="!t.availability.available" class="small error">
          <li v-for="(r, i) in t.availability.reasons" :key="i">{{ r }}</li>
        </ul>
        <details class="small">
          <summary>Known limitations</summary>
          <ul>
            <li v-for="(l, i) in t.knownLimitations" :key="i">{{ l }}</li>
          </ul>
        </details>
      </article>
    </div>
  </section>
</template>
