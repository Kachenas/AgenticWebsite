import type { AtlasEvent } from "@atlas/contracts";
import { onMounted, onUnmounted, ref, shallowRef, type Ref, type ShallowRef } from "vue";

import { ApiError } from "../api/client.js";
import { listen } from "../realtime/socket.js";
import { LatestOnly } from "./latest.js";

export interface Live<T> {
  data: ShallowRef<T | null>;
  error: Ref<string | null>;
  loading: Ref<boolean>;
  refresh: () => Promise<void>;
}

/**
 * Load authoritative state from the API and keep it current: re-fetch (debounced) when a
 * relevant event arrives and after every (re)connect. Only the newest request's response is
 * applied, so repeated or out-of-order notifications cannot corrupt what is shown.
 */
export function useLive<T>(
  loader: () => Promise<T>,
  options: {
    relevant?: (event: AtlasEvent) => boolean;
    debounceMs?: number;
    onEvent?: (event: AtlasEvent) => void;
  } = {},
): Live<T> {
  const data = shallowRef<T | null>(null);
  const error = ref<string | null>(null);
  const loading = ref(true);
  const latest = new LatestOnly();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const refresh = async () => {
    try {
      const applied = await latest.run(loader, (value) => {
        data.value = value;
        error.value = null;
      });
      if (applied) loading.value = false;
    } catch (e) {
      error.value =
        e instanceof ApiError || e instanceof Error ? e.message : "Something went wrong";
      loading.value = false;
    }
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void refresh(), options.debounceMs ?? 150);
  };

  let stop: (() => void) | null = null;
  onMounted(() => {
    void refresh();
    stop = listen({
      onEvent: (event) => {
        if (options.relevant && !options.relevant(event)) return;
        options.onEvent?.(event);
        schedule();
      },
      onResync: () => void refresh(),
    });
  });
  onUnmounted(() => {
    stop?.();
    if (timer) clearTimeout(timer);
  });
  return { data, error, loading, refresh };
}
