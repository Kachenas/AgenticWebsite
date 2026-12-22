import { describe, expect, it } from "vitest";

import { approvalDecisionInputSchema, pendingActionSchema } from "./index.js";

describe("approvalDecisionInputSchema", () => {
  it("accepts approve and reject without a comment", () => {
    expect(approvalDecisionInputSchema.safeParse({ decision: "approve" }).success).toBe(true);
    expect(approvalDecisionInputSchema.safeParse({ decision: "reject" }).success).toBe(true);
  });

  it("requires a comment to request a revision", () => {
    expect(approvalDecisionInputSchema.safeParse({ decision: "request_revision" }).success).toBe(
      false,
    );
    expect(
      approvalDecisionInputSchema.safeParse({
        decision: "request_revision",
        comment: "Add a blog section",
      }).success,
    ).toBe(true);
  });

  it("rejects unknown decisions and keys", () => {
    expect(approvalDecisionInputSchema.safeParse({ decision: "maybe" }).success).toBe(false);
    expect(
      approvalDecisionInputSchema.safeParse({ decision: "approve", reviewer: "x" }).success,
    ).toBe(false);
  });
});

describe("pendingActionSchema", () => {
  it("discriminates by type", () => {
    expect(pendingActionSchema.safeParse({ type: "paused" }).success).toBe(true);
    expect(pendingActionSchema.safeParse({ type: "approval" }).success).toBe(false);
  });
});
