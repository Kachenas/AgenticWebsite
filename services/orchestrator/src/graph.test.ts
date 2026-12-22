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
