import { describe, expect, it } from "vitest";

import { sqlStringLiteral } from "./helpers.js";

describe("sqlStringLiteral", () => {
  it("quotes plain values", () => {
    expect(sqlStringLiteral("in_progress")).toBe("'in_progress'");
  });

  it("escapes embedded single quotes", () => {
    expect(sqlStringLiteral("o'brien")).toBe("'o''brien'");
  });
});
