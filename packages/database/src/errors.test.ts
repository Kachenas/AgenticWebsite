import { describe, expect, it } from "vitest";

import { getPgErrorDetails } from "./errors.js";

describe("getPgErrorDetails", () => {
  it("reads code and constraint from a pg error", () => {
    expect(getPgErrorDetails({ code: "23505", constraint: "agents_key_unique" })).toEqual({
      code: "23505",
      constraint: "agents_key_unique",
    });
  });

  it("unwraps Drizzle's cause chain", () => {
    const pgError = Object.assign(new Error("dup"), { code: "23514", constraint: "c" });
    const wrapped = new Error("Failed query", { cause: pgError });
    expect(getPgErrorDetails(wrapped)).toEqual({ code: "23514", constraint: "c" });
  });

  it("ignores Node system error codes and non-errors", () => {
    expect(getPgErrorDetails(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBeNull();
    expect(getPgErrorDetails("boom")).toBeNull();
    expect(getPgErrorDetails(null)).toBeNull();
  });
});
