import { describe, expect, it } from "vitest";

import { AGENT_STATUSES, agentStatusSchema, isTerminalAgentStatus } from "./index.js";

describe("agentStatusSchema", () => {
  it("accepts every canonical status", () => {
    for (const status of AGENT_STATUSES) {
      expect(agentStatusSchema.parse(status)).toBe(status);
    }
  });

  it("rejects unknown or presentation-only values", () => {
    for (const value of ["typing", "celebrating", "", "WORKING", null, 1]) {
      expect(agentStatusSchema.safeParse(value).success).toBe(false);
    }
  });

  it("has no duplicate statuses", () => {
    expect(new Set(AGENT_STATUSES).size).toBe(AGENT_STATUSES.length);
  });
});

describe("isTerminalAgentStatus", () => {
  it("treats completed, failed, and cancelled as terminal", () => {
    expect(isTerminalAgentStatus("completed")).toBe(true);
    expect(isTerminalAgentStatus("failed")).toBe(true);
    expect(isTerminalAgentStatus("cancelled")).toBe(true);
  });

  it("treats blocked and waiting as recoverable", () => {
    expect(isTerminalAgentStatus("blocked")).toBe(false);
    expect(isTerminalAgentStatus("waiting")).toBe(false);
  });
});
