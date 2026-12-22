import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { describe, expect, it, vi } from "vitest";

import { useLive } from "../state/useLive.js";
import { deliver, listen, simulateResync } from "./socket.js";

const PROJECT = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
const raw = (id: string, projectId = PROJECT) => ({
  eventId: id,
  eventType: "task.status_changed",
  schemaVersion: 1,
  stream: "task",
  sequence: 1,
  projectId,
  occurredAt: "2026-12-22T10:00:00.000Z",
  actor: { type: "system", id: "x" },
  correlationId: null,
  subject: { type: "task", id: PROJECT },
  payload: {},
});

describe("deliver", () => {
  it("dispatches valid events once and ignores malformed ones", () => {
    const seen: string[] = [];
    const stop = listen({ onEvent: (e) => seen.push(e.eventId) });
    deliver(raw("00000000-0000-4000-8000-000000000001"));
    deliver(raw("00000000-0000-4000-8000-000000000001"));
    deliver({ eventId: "not-an-event" });
    deliver(raw("00000000-0000-4000-8000-000000000002"));
    stop();
    expect(seen).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ]);
  });
});

describe("useLive", () => {
  it("re-fetches on relevant events (debounced) and after every reconnect", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const loader = vi.fn(() => Promise.resolve(++calls));
    const Probe = defineComponent({
      setup() {
        const live = useLive(loader, { relevant: (e) => e.projectId === PROJECT, debounceMs: 50 });
        return () => h("span", String(live.data.value));
      },
    });
    const wrapper = mount(Probe);
    await flushPromises();
    expect(wrapper.text()).toBe("1");

    // A burst of three relevant events causes one refresh; another project's event causes none.
    deliver(raw("00000000-0000-4000-8000-000000000011"));
    deliver(raw("00000000-0000-4000-8000-000000000012"));
    deliver(raw("00000000-0000-4000-8000-000000000013", "0b6a4c1e-2f3d-4e5a-8b7c-9d0e1f2a3b4c"));
    deliver(raw("00000000-0000-4000-8000-000000000011"));
    await vi.advanceTimersByTimeAsync(60);
    await flushPromises();
    expect(loader).toHaveBeenCalledTimes(2);

    // Reconnect: everything is re-fetched from the API.
    simulateResync();
    await flushPromises();
    expect(loader).toHaveBeenCalledTimes(3);
    expect(wrapper.text()).toBe("3");
    wrapper.unmount();
    vi.useRealTimers();
  });
});
