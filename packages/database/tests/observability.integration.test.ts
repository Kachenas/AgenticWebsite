import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createAgentRun,
  createProjectRepository,
  failInterruptedRuns,
  getAgentRun,
  insertSpans,
  listRecentTraces,
  listTraceIdsForTask,
  listTraceSpans,
  liveInstanceIds,
  pruneSpans,
  upsertAgent,
  upsertHeartbeats,
  type SpanInsert,
} from "../src/index.js";
import { createTestDatabase, resolveTestAdminUrl, type TestDatabase } from "../src/testing.js";

let testDb: TestDatabase;
let agentId: string;

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  ({ id: agentId } = await upsertAgent(testDb.db, {
    key: "project-manager",
    name: "Project Manager",
    role: "pm",
    instructionsVersion: "pm-v1",
    modelConfig: {},
    toolPolicy: {},
  }));
});
afterAll(async () => {
  await testDb.destroy();
});

const span = (
  traceId: string,
  spanId: string,
  startedAt: Date,
  attributes: SpanInsert["attributes"] = {},
  parentSpanId: string | null = null,
): SpanInsert => ({
  traceId,
  spanId,
  parentSpanId,
  name: parentSpanId ? `child ${spanId}` : `root ${spanId}`,
  kind: parentSpanId ? "internal" : "server",
  status: "ok",
  statusMessage: null,
  startedAt,
  durationMs: 12.5,
  service: "atlas-test",
  attributes,
  events: [{ name: "exception", at: startedAt, attributes: { "exception.message": "x" } }],
});

describe("trace storage", () => {
  it("indexes Atlas ids, finds a task's traces, ignores duplicates, and prunes by age", async () => {
    const taskId = randomUUID();
    const runId = randomUUID();
    const now = new Date();
    const old = new Date(now.getTime() - 10 * 86_400_000);
    await insertSpans(testDb.db, [
      span("a".repeat(32), "1".repeat(16), now, { "atlas.task_id": taskId }),
      span("a".repeat(32), "2".repeat(16), now, { "atlas.agent_run_id": runId }, "1".repeat(16)),
      span("b".repeat(32), "3".repeat(16), now, {
        "atlas.agent_run_id": runId,
        "atlas.task_id": "not-a-uuid",
      }),
      span("c".repeat(32), "4".repeat(16), old),
    ]);
    // Re-export of the same span is ignored.
    await insertSpans(testDb.db, [span("a".repeat(32), "1".repeat(16), now)]);

    expect((await listTraceSpans(testDb.db, "a".repeat(32))).map((s) => s.spanId)).toEqual([
      "1".repeat(16),
      "2".repeat(16),
    ]);
    const traces = await listTraceIdsForTask(testDb.db, taskId, [runId]);
    expect(traces.map((t) => t.traceId).sort()).toEqual(["a".repeat(32), "b".repeat(32)]);
    const recent = await listRecentTraces(testDb.db, {
      since: new Date(now.getTime() - 60_000),
      limit: 10,
    });
    expect(recent.find((t) => t.traceId === "a".repeat(32))).toMatchObject({
      spanCount: 2,
      rootName: `root ${"1".repeat(16)}`,
      taskId,
    });

    expect(await pruneSpans(testDb.db, new Date(now.getTime() - 86_400_000))).toBe(1);
    expect(await listTraceSpans(testDb.db, "c".repeat(32))).toEqual([]);
  });
});

describe("instance liveness", () => {
  it("treats fresh, non-stopped heartbeats as live and spares their runs at startup", async () => {
    const live = randomUUID();
    const stale = randomUUID();
    const stopped = randomUUID();
    const now = new Date();
    const beat = (instanceId: string, beatAt: Date, status: "ok" | "stopped") => ({
      component: "api",
      instanceId,
      host: "h",
      pid: 1,
      status,
      details: {},
      startedAt: beatAt,
      beatAt,
      intervalMs: 1_000,
    });
    await upsertHeartbeats(testDb.db, [
      beat(live, now, "ok"),
      beat(stale, new Date(now.getTime() - 10_000), "ok"),
      beat(stopped, now, "stopped"),
    ]);
    // Upsert keeps one row per component and instance.
    await upsertHeartbeats(testDb.db, [beat(live, now, "ok")]);
    const instances = await liveInstanceIds(testDb.db, now);
    expect(instances.has(live)).toBe(true);
    expect(instances.has(stale)).toBe(false);
    expect(instances.has(stopped)).toBe(false);

    const project = async () =>
      (
        await createProjectRepository(testDb.db).create(
          { name: randomUUID() },
          { actor: { type: "user", id: "u" }, correlationId: "c" },
        )
      ).id;
    const run = async (instanceId: string) =>
      createAgentRun(testDb.db, {
        agentId,
        projectId: await project(),
        provider: "fake",
        model: "m",
        promptVersion: "p",
        correlationId: "c",
        input: {},
        instanceId,
      });
    const owned = await run(live);
    const orphan = await run(stale);
    const failed = await failInterruptedRuns(testDb.db, instances);
    expect(failed).toContain(orphan.id);
    expect(failed).not.toContain(owned.id);
    expect((await getAgentRun(testDb.db, owned.id))?.status).toBe("queued");
    expect((await getAgentRun(testDb.db, owned.id))?.lastActivityAt).toBeInstanceOf(Date);
  });
});
