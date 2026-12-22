import type { TaskEdge } from "@atlas/database";

/**
 * Dependency-graph checks (ARCHITECTURE.md §8.2: "detect dependency cycles in domain logic").
 * Edge `{ taskId, dependsOnTaskId }` means `taskId` waits for `dependsOnTaskId`.
 */

/**
 * If adding `edge` would create a cycle, return the cycle as a list of task ids starting and
 * ending at `edge.taskId`; otherwise null. A cycle exists iff `dependsOnTaskId` already
 * (transitively) depends on `taskId`.
 */
export function cycleIfAdded(edges: readonly TaskEdge[], edge: TaskEdge): string[] | null {
  if (edge.taskId === edge.dependsOnTaskId) return [edge.taskId, edge.taskId];
  const dependsOn = new Map<string, string[]>();
  for (const e of edges)
    dependsOn.set(e.taskId, [...(dependsOn.get(e.taskId) ?? []), e.dependsOnTaskId]);

  // BFS from the new dependency, following "depends on" edges, looking for the dependent task.
  const previous = new Map<string, string>();
  const queue = [edge.dependsOnTaskId];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const node = queue.shift();
    if (node === undefined) break;
    if (node === edge.taskId) {
      const path = [node];
      let cursor = node;
      while (cursor !== edge.dependsOnTaskId) {
        const prev = previous.get(cursor);
        if (prev === undefined) break;
        path.unshift(prev);
        cursor = prev;
      }
      return [edge.taskId, ...path];
    }
    for (const next of dependsOn.get(node) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        previous.set(next, node);
        queue.push(next);
      }
    }
  }
  return null;
}
