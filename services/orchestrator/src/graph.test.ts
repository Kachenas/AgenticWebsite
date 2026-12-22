import { MemorySaver } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";

import {
  approvalResumeSchema,
  buildPlanningGraph,
  clarificationResumeSchema,
  retryResumeSchema,
  type GraphDeps,
} from "./graph.js";

describe("project-planning graph", () => {
  it("compiles with the documented nodes", async () => {
    // Nodes are not executed here, so dependencies are never touched.
    const graph = buildPlanningGraph({} as GraphDeps, new MemorySaver());
    const nodes = Object.keys((await graph.getGraphAsync()).nodes).sort();
    expect(nodes).toEqual([
      "__end__",
      "__start__",
      "analyze",
      "await_approval",
      "await_clarification",
      "await_retry",
      "close_rejected",
      "finalize",
      "intake",
      "request_approval",
    ]);
  });

  it("routes analysis outcomes and decisions along the documented edges", async () => {
    const graph = await buildPlanningGraph({} as GraphDeps, new MemorySaver()).getGraphAsync();
    const edges = graph.edges.map((e) => `${e.source}->${e.target}`).sort();
    expect(edges).toEqual(
      expect.arrayContaining([
        "__start__->intake",
        "intake->analyze",
        "analyze->request_approval",
        "analyze->await_clarification",
        "analyze->await_retry",
        "await_clarification->analyze",
        "await_retry->analyze",
        "request_approval->await_approval",
        "await_approval->finalize",
        "await_approval->close_rejected",
        "await_approval->analyze",
        "finalize->__end__",
        "close_rejected->__end__",
      ]),
    );
  });
});

describe("resume payload validation", () => {
  it("accepts well-formed resume values", () => {
    expect(
      clarificationResumeSchema.safeParse({ responseDocumentId: crypto.randomUUID() }).success,
    ).toBe(true);
    expect(approvalResumeSchema.safeParse({ decision: "approved", comment: null }).success).toBe(
      true,
    );
    expect(retryResumeSchema.safeParse({ action: "retry" }).success).toBe(true);
  });

  it("rejects malformed resume values", () => {
    expect(clarificationResumeSchema.safeParse({ responseDocumentId: "x" }).success).toBe(false);
    expect(approvalResumeSchema.safeParse({ decision: "approve", comment: null }).success).toBe(
      false,
    );
    expect(retryResumeSchema.safeParse({ action: "skip" }).success).toBe(false);
  });
});

describe("run classification in queue mode (ADR-017)", () => {
  it("never treats a queued developer or QA run as orphaned; it waits for a worker", async () => {
    const { classifyRuns } = await import("./monitor.js");
    const now = new Date();
    const run = (agentKey: string, status: string) => ({
      id: `${agentKey}-${status}`,
      agentKey,
      projectId: "p",
      taskId: null,
      status,
      instanceId: "dead-api",
      traceId: null,
      lastActivityAt: now,
      createdAt: now,
    });
    const findings = classifyRuns(
      [
        run("full-stack-developer", "queued"),
        run("full-stack-developer", "working"),
        run("project-manager", "queued"),
      ] as never,
      new Set(),
      {
        now,
        stallAfterMs: 60_000,
        currentInstance: "api",
        keepQueuedAgentKeys: new Set(["full-stack-developer"]),
      },
    );
    expect(findings.map((f) => f.runId)).toEqual([
      "full-stack-developer-working",
      "project-manager-queued",
    ]);
  });
});

describe("service passwords (ADR-017)", () => {
  it("places managed passwords into the URLs and removes them from the environment", async () => {
    const { applyServicePasswords } = await import("./runtime.js");
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: "postgresql://atlas@db.internal:5432/atlas?sslmode=require",
      DATABASE_PASSWORD: "p@ss:w/rd",
      REDIS_URL: "rediss://default@cache.internal:6379",
      REDIS_PASSWORD: "tok",
    };
    applyServicePasswords(env);
    expect(new URL(env["DATABASE_URL"] ?? "").password).toBe("p%40ss%3Aw%2Frd");
    expect(env["DATABASE_URL"]).toContain("sslmode=require");
    expect(env["REDIS_URL"]).toBe("rediss://default:tok@cache.internal:6379");
    expect(env["DATABASE_PASSWORD"]).toBeUndefined();
  });
});
