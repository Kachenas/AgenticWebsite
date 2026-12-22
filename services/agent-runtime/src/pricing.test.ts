import { describe, expect, it } from "vitest";

import { estimateCostUsd } from "./pricing.js";

describe("estimateCostUsd", () => {
  it("prices Opus 5.5 input, output, and cache tokens", () => {
    // 10k in @ $4/M = 0.04; 5k out @ $20/M = 0.10; 2k cache read @ $0.20/M = 0.0004;
    // 1k cache write @ $5/M = 0.005
    expect(
      estimateCostUsd("claude-opus-5-5", {
        inputTokens: 10_000,
        outputTokens: 5_000,
        cacheReadTokens: 2_000,
        cacheWriteTokens: 1_000,
      }),
    ).toBeCloseTo(0.1454, 6);
  });

  it("returns null for unknown models", () => {
    expect(
      estimateCostUsd("some-other-model", {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBeNull();
  });
});
