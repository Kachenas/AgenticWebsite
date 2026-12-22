import type { AtlasEvent } from "@atlas/contracts";

/**
 * Remembers recently seen event ids so a notification delivered twice (reconnect, publisher
 * restart, two rooms) is handled once. Bounded: the oldest ids are forgotten first.
 */
export class EventDeduper {
  private readonly seen = new Set<string>();

  constructor(private readonly capacity = 2_000) {}

  /** True the first time an id is seen. */
  add(eventId: string): boolean {
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }
}

/**
 * Merge events into a timeline: unique by id, newest first (time, then stream sequence), so
 * repeated or out-of-order deliveries always produce the same list.
 */
export function mergeEvents(
  current: readonly AtlasEvent[],
  incoming: readonly AtlasEvent[],
  limit = 500,
): AtlasEvent[] {
  const byId = new Map(current.map((e) => [e.eventId, e]));
  for (const event of incoming) byId.set(event.eventId, event);
  return [...byId.values()]
    .sort(
      (a, b) =>
        b.occurredAt.localeCompare(a.occurredAt) ||
        b.sequence - a.sequence ||
        a.stream.localeCompare(b.stream),
    )
    .slice(0, limit);
}

/** Whether an event concerns a project (dashboards subscribe broadly, views filter). */
export function forProject(projectId: string) {
  return (event: AtlasEvent) => event.projectId === projectId;
}
