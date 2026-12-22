<script setup lang="ts">
import { computed } from "vue";

import { label } from "../../format.js";
import { ROOMS, type RoomId } from "../../office3d/layout.js";
import type { AgentPresence } from "../../office3d/presence.js";
import { presenceDetail, type SceneRoom } from "../../office3d/view-model.js";
import StatusBadge from "../StatusBadge.vue";

/** Non-3D office: the same rooms and agents as a plain floor plan (also the 3D fallback). */
const props = defineProps<{
  presences: AgentPresence[];
  rooms: SceneRoom[];
  selected: string | null;
  focus: RoomId | null;
}>();
defineEmits<{ select: [key: string] }>();

const byRoom = computed(() =>
  ROOMS.map((room) => ({
    room,
    indicator: props.rooms.find((r) => r.id === room.id)?.indicator ?? null,
    agents: props.presences.filter((p) => p.roomId === room.id),
  })),
);
const unplaced = computed(() => props.presences.filter((p) => p.roomId === null));
</script>

<template>
  <div class="floor-plan" data-testid="floor-plan">
    <section
      v-for="{ room, indicator, agents } in byRoom"
      :key="room.id"
      class="plan-room"
      :class="{ focused: focus === room.id }"
      :data-room="room.id"
    >
      <h3>{{ room.name }}</h3>
      <p class="muted small">{{ room.purpose }}</p>
      <p v-if="indicator" class="indicator small">{{ indicator }}</p>
      <ul class="list">
        <li v-for="p in agents" :key="p.agent.key">
          <button
            type="button"
            class="plan-agent"
            :class="{ selected: selected === p.agent.key, inactive: p.status === 'offline' }"
            :data-agent="p.agent.key"
            :data-status="p.status"
            :aria-pressed="selected === p.agent.key"
            @click="$emit('select', p.agent.key)"
          >
            <span class="row">
              <strong class="grow">{{ p.agent.displayName }}</strong>
              <StatusBadge :status="p.status" :tone="p.tone" />
            </span>
            <span v-if="presenceDetail(p)" class="muted small">{{ presenceDetail(p) }}</span>
          </button>
        </li>
      </ul>
      <p v-if="agents.length === 0" class="muted small">No agents work here.</p>
    </section>
    <section v-if="unplaced.length" class="plan-room">
      <h3>Not placed</h3>
      <ul class="list">
        <li v-for="p in unplaced" :key="p.agent.key">
          <button type="button" class="plan-agent" @click="$emit('select', p.agent.key)">
            {{ p.agent.displayName }} · {{ label(p.status) }}
          </button>
        </li>
      </ul>
    </section>
  </div>
</template>
