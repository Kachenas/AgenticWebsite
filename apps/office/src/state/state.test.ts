import type { AtlasEvent } from "@atlas/contracts";
import { describe, expect, it } from "vitest";

import { EventDeduper, mergeEvents } from "./events.js";
import { LatestOnly } from "./latest.js";

const event = (id: number, at: string, stream: AtlasEvent["stream"] = "task"): AtlasEvent => ({
  eventId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  eventType: "task.status_changed",
  schemaVersion: 1,
  stream,
  sequence: id,
  projectId: "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f",
  occurredAt: at,
  actor: { type: "system", id: "x" },
  correlationId: null,
  subject: { type: "task", id: "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f" },
  payload: {},
});

describe("EventDeduper", () => {
  it("accepts each id once and forgets the oldest beyond capacity", () => {
    const d = new EventDeduper(2);
    expect([d.add("a"), d.add("a"), d.add("b"), d.add("c"), d.add("a")]).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
  });
});

describe("mergeEvents", () => {
  it("is idempotent and order-independent for repeated, out-of-order deliveries", () => {
    const e1 = event(1, "2026-12-22T10:00:00.000Z");
    const e2 = event(2, "2026-12-22T10:00:01.000Z");
    const e3 = event(3, "2026-12-22T10:00:01.000Z", "workflow");
    const inOrder = mergeEvents(mergeEvents(mergeEvents([], [e1]), [e2]), [e3]);
    const shuffled = mergeEvents(mergeEvents(mergeEvents([], [e3, e1]), [e2, e3]), [e1, e2]);
    expect(shuffled).toEqual(inOrder);
    expect(inOrder.map((e) => e.sequence)).toEqual([3, 2, 1]);
  });
});

describe("LatestOnly", () => {
  it("drops a slow, older response that arrives after a newer one", async () => {
    const latest = new LatestOnly();
    const applied: string[] = [];
    let releaseOld: (v: string) => void = () => undefined;
    const old = latest.run(
      () => new Promise<string>((resolve) => (releaseOld = resolve)),
      (v) => applied.push(v),
    );
    const fresh = latest.run(
      () => Promise.resolve("new"),
      (v) => applied.push(v),
    );
    await fresh;
    releaseOld("old");
    expect(await old).toBe(false);
    expect(applied).toEqual(["new"]);
  });
});
