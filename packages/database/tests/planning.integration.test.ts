import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PG_ERROR_CODES,
  createAgentRun,
  createDocument,
  createProjectRepository,
  failInterruptedRuns,
  getAgentRun,
  getPgErrorDetails,
  latestAgentRun,
  listAgentRunsForProject,
  lockProject,
  nextDocumentVersion,
  projectSpendUsd,
  recordModelUsage,
  schema,
  transitionAgentRun,
  upsertAgent,
  usageTotalsForRuns,
} from "../src/index.js";
import { createTestDatabase, resolveTestAdminUrl, type TestDatabase } from "../src/testing.js";
import { eq } from "drizzle-orm";

const actor = { type: "user", id: "local-user" } as const;
let testDb: TestDatabase;
let agentId: string;

async function newProject(): Promise<string> {
  const project = await createProjectRepository(testDb.db).create(
    { name: `p-${randomUUID()}` },
    { actor, correlationId: "c" },
  );
  return project.id;
}

const runInput = (projectId: string) => ({
  agentId,
  projectId,
  provider: "fake",
  model: "claude-opus-5-5",
  promptVersion: "pm-v1",
  correlationId: "corr-1",
  input: { briefDocumentId: randomUUID(), clarificationRounds: [] },
});

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  ({ id: agentId } = await upsertAgent(testDb.db, {
    key: "project-manager",
    name: "Project Manager",
    role: "pm",
    instructionsVersion: "pm-v1",
    modelConfig: { model: "claude-opus-5-5" },
    toolPolicy: { allowedTools: [] },
  }));
});

afterAll(async () => {
  await testDb.destroy();
});

describe("upsertAgent", () => {
  it("is idempotent by key and updates the version", async () => {
    const again = await upsertAgent(testDb.db, {
      key: "project-manager",
      name: "Project Manager",
      role: "pm",
      instructionsVersion: "pm-v2",
      modelConfig: {},
      toolPolicy: {},
    });
    expect(again.id).toBe(agentId);
    const [row] = await testDb.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    expect(row?.instructionsVersion).toBe("pm-v2");
  });
});

describe("agent runs", () => {
  it("records a status event for creation and each transition", async () => {
    const projectId = await newProject();
    const run = await createAgentRun(testDb.db, runInput(projectId));
    await transitionAgentRun(testDb.db, run.id, ["queued"], "starting", { startedAt: new Date() });
    await transitionAgentRun(testDb.db, run.id, ["starting"], "completed", {
      outcome: "plan",
      endedAt: new Date(),
    });

    const events = await testDb.db
      .select()
      .from(schema.agentEvents)
      .where(eq(schema.agentEvents.agentRunId, run.id))
      .orderBy(schema.agentEvents.recordedAt);
    expect(events.map((e) => e.payload)).toEqual([
      expect.objectContaining({ from: null, to: "queued" }),
      expect.objectContaining({ from: "queued", to: "starting" }),
      expect.objectContaining({ from: "starting", to: "completed", outcome: "plan" }),
    ]);
    expect(events.every((e) => e.correlationId === "corr-1")).toBe(true);

    const loaded = await getAgentRun(testDb.db, run.id);
    expect(loaded).toMatchObject({
      status: "completed",
      outcome: "plan",
      agentKey: "project-manager",
    });
  });

  it("refuses a transition from an unexpected status", async () => {
    const projectId = await newProject();
    const run = await createAgentRun(testDb.db, runInput(projectId));
    await transitionAgentRun(testDb.db, run.id, ["queued"], "cancelled", { endedAt: new Date() });
    await expect(
      transitionAgentRun(testDb.db, run.id, ["queued", "thinking"], "completed"),
    ).resolves.toBeNull();
    expect((await getAgentRun(testDb.db, run.id))?.status).toBe("cancelled");
  });

  it("allows only one active run per agent per project", async () => {
    const projectId = await newProject();
    const first = await createAgentRun(testDb.db, runInput(projectId));
    const error = await createAgentRun(testDb.db, runInput(projectId)).catch((e: unknown) => e);
    expect(getPgErrorDetails(error)).toEqual({
      code: PG_ERROR_CODES.uniqueViolation,
      constraint: "agent_runs_one_active_per_agent_idx",
    });

    await transitionAgentRun(testDb.db, first.id, ["queued"], "failed", { endedAt: new Date() });
    await expect(createAgentRun(testDb.db, runInput(projectId))).resolves.toBeTruthy();
  });

  it("lists runs newest first and finds the latest", async () => {
    const projectId = await newProject();
    const a = await createAgentRun(testDb.db, runInput(projectId));
    await transitionAgentRun(testDb.db, a.id, ["queued"], "completed");
    const b = await createAgentRun(testDb.db, runInput(projectId));
    expect((await listAgentRunsForProject(testDb.db, projectId, 10)).map((r) => r.id)).toEqual([
      b.id,
      a.id,
    ]);
    expect((await latestAgentRun(testDb.db, projectId, agentId))?.id).toBe(b.id);
  });

  it("fails interrupted runs at startup with a retryable error", async () => {
    const projectId = await newProject();
    const run = await createAgentRun(testDb.db, runInput(projectId));
    await transitionAgentRun(testDb.db, run.id, ["queued"], "thinking");

    const failed = await failInterruptedRuns(testDb.db);
    expect(failed).toContain(run.id);
    expect(await getAgentRun(testDb.db, run.id)).toMatchObject({
      status: "failed",
      error: { failureClass: "interrupted", retryable: true },
    });
  });
});

describe("documents", () => {
  it("versions documents per project and type, and rejects duplicate versions", async () => {
    const projectId = await newProject();
    const doc = (version: number) => ({
      id: randomUUID(),
      projectId,
      type: "brief" as const,
      title: "Brief",
      storageUri: `local://projects/${projectId}/brief-v${String(version)}.json`,
      contentType: "application/json",
      sizeBytes: 10,
      sha256: "x",
      agentRunId: null,
      createdBy: actor,
      version,
    });

    await testDb.db.transaction(async (tx) => {
      expect(await lockProject(tx, projectId)).toBe(true);
      const v = await nextDocumentVersion(tx, projectId, "brief");
      expect(v).toBe(1);
      await createDocument(tx, doc(v));
    });
    expect(await nextDocumentVersion(testDb.db, projectId, "brief")).toBe(2);
    expect(await nextDocumentVersion(testDb.db, projectId, "requirements")).toBe(1);

    const error = await createDocument(testDb.db, doc(1)).catch((e: unknown) => e);
    expect(getPgErrorDetails(error)?.constraint).toBe("documents_project_type_version_unique");
  });

  it("lockProject reports a missing project", async () => {
    await expect(lockProject(testDb.db, randomUUID())).resolves.toBe(false);
  });
});

describe("model usage", () => {
  it("totals usage per run and spend per project", async () => {
    const projectId = await newProject();
    const run = await createAgentRun(testDb.db, runInput(projectId));
    const call = {
      agentRunId: run.id,
      projectId,
      provider: "anthropic",
      model: "claude-opus-5-5",
      requestedModel: "claude-opus-5-5",
      purpose: "generate",
      succeeded: true,
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 10,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.014,
      pricingVersion: "v",
    };
    await recordModelUsage(testDb.db, [
      call,
      { ...call, purpose: "repair", estimatedCostUsd: 0.006 },
    ]);

    const totals = (await usageTotalsForRuns(testDb.db, [run.id])).get(run.id);
    expect(totals).toEqual({
      calls: 2,
      inputTokens: 2000,
      outputTokens: 1000,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.02,
    });
    expect(await projectSpendUsd(testDb.db, projectId)).toBeCloseTo(0.02, 6);

    await recordModelUsage(testDb.db, [{ ...call, estimatedCostUsd: null }]);
    expect(
      (await usageTotalsForRuns(testDb.db, [run.id])).get(run.id)?.estimatedCostUsd,
    ).toBeNull();
  });
});
