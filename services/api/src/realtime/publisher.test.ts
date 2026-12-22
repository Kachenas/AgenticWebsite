import type { AtlasEvent, EventStream } from "@atlas/contracts";
import { describe, expect, it } from "vitest";

import { EventPublisher, type PublisherSource } from "./publisher.js";

function event(stream: EventStream, sequence: number): AtlasEvent {
  return {
    eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    eventType: "task.status_changed",
    schemaVersion: 1,
    stream,
    sequence,
    projectId: "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f",
    occurredAt: new Date().toISOString(),
    actor: { type: "system", id: "test" },
    correlationId: null,
    subject: { type: "task", id: "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f" },
    payload: {},
  };
}

/** A fake outbox: `commit` makes rows visible, possibly out of sequence order. */
function source(start: number) {
  const visible: AtlasEvent[] = [];
  let failing = false;
  const s: PublisherSource & { commit(seq: number): void; fail(on: boolean): void } = {
    maxSequences: () => Promise.resolve({ workflow: 0, task: start, agent: 0 }),
    eventsAfter: (stream, after) => {
      if (failing) return Promise.reject(new Error("db down"));
      return Promise.resolve(
        visible
          .filter((e) => e.stream === stream && e.sequence > after)
          .sort((a, b) => a.sequence - b.sequence),
      );
    },
    commit: (seq) => visible.push(event("task", seq)),
    fail: (on) => {
      failing = on;
    },
  };
  return s;
}

describe("EventPublisher", () => {
  it("starts at the current end and delivers new events once", async () => {
    const src = source(5);
    const emitted: number[] = [];
    const publisher = new EventPublisher(
      src,
      (e) => emitted.push(e.sequence),
      () => undefined,
    );
    await publisher.start();
    await publisher.stop();
    src.commit(3); // older than the start: never delivered
    src.commit(6);
    src.commit(7);
    await publisher.tick();
    await publisher.tick();
    expect(emitted).toEqual([6, 7]);
    expect(publisher.watermarks()["task"]).toBe(7);
  });

  it("delivers events from a late-committing transaction without duplicates", async () => {
    const src = source(0);
    let now = 0;
    const emitted: number[] = [];
    const publisher = new EventPublisher(
      src,
      (e) => emitted.push(e.sequence),
      () => undefined,
      { gapGraceMs: 1_000, now: () => now },
    );
    await publisher.start();
    await publisher.stop();
    src.commit(1);
    src.commit(3); // 2 is still in flight
    await publisher.tick();
    expect(emitted).toEqual([1, 3]);
    expect(publisher.watermarks()["task"]).toBe(1);
    now = 500;
    src.commit(2); // the slow transaction commits within the grace period
    await publisher.tick();
    await publisher.tick();
    expect(emitted).toEqual([1, 3, 2]);
    expect(publisher.watermarks()["task"]).toBe(3);
  });

  it("skips a sequence that never appears (rolled back) after the grace period", async () => {
    const src = source(0);
    let now = 0;
    const emitted: number[] = [];
    const publisher = new EventPublisher(
      src,
      (e) => emitted.push(e.sequence),
      () => undefined,
      { gapGraceMs: 1_000, now: () => now },
    );
    await publisher.start();
    await publisher.stop();
    src.commit(2);
    await publisher.tick();
    expect(publisher.watermarks()["task"]).toBe(0);
    now = 2_000;
    await publisher.tick();
    expect(publisher.watermarks()["task"]).toBe(2);
    src.commit(3);
    await publisher.tick();
    expect(emitted).toEqual([2, 3]);
  });

  it("asks clients to resync after polling recovers from an error", async () => {
    const src = source(0);
    let resyncs = 0;
    const errors: unknown[] = [];
    const publisher = new EventPublisher(
      src,
      () => undefined,
      () => (resyncs += 1),
      { onError: (e) => errors.push(e) },
    );
    await publisher.start();
    await publisher.stop();
    src.fail(true);
    await publisher.tick();
    expect(errors).toHaveLength(1);
    src.fail(false);
    src.commit(1);
    await publisher.tick();
    expect(resyncs).toBe(1);
  });
});
