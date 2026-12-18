import { describe, expect, it } from "vitest";

import {
  PROJECT_NAME_MAX_LENGTH,
  createProjectInputSchema,
  listProjectsQuerySchema,
  projectIdParamsSchema,
} from "./index.js";

describe("createProjectInputSchema", () => {
  it("accepts a name and trims whitespace", () => {
    expect(createProjectInputSchema.parse({ name: "  Hotel site  " })).toEqual({
      name: "Hotel site",
    });
  });

  it("accepts an optional description", () => {
    const parsed = createProjectInputSchema.parse({ name: "x", description: "Boutique hotel" });
    expect(parsed.description).toBe("Boutique hotel");
  });

  it("rejects blank or over-long names", () => {
    expect(createProjectInputSchema.safeParse({ name: "   " }).success).toBe(false);
    expect(
      createProjectInputSchema.safeParse({ name: "a".repeat(PROJECT_NAME_MAX_LENGTH + 1) }).success,
    ).toBe(false);
  });

  it("rejects unknown keys so clients cannot set server-owned fields", () => {
    expect(createProjectInputSchema.safeParse({ name: "x", status: "active" }).success).toBe(false);
    expect(createProjectInputSchema.safeParse({ name: "x", id: crypto.randomUUID() }).success).toBe(
      false,
    );
  });
});

describe("projectIdParamsSchema", () => {
  it("requires a UUID", () => {
    expect(projectIdParamsSchema.safeParse({ projectId: crypto.randomUUID() }).success).toBe(true);
    expect(projectIdParamsSchema.safeParse({ projectId: "1" }).success).toBe(false);
    expect(projectIdParamsSchema.safeParse({ projectId: "../etc" }).success).toBe(false);
  });
});

describe("listProjectsQuerySchema", () => {
  it("defaults and coerces the limit", () => {
    expect(listProjectsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listProjectsQuerySchema.parse({ limit: "10" })).toEqual({ limit: 10 });
  });

  it("bounds the limit", () => {
    expect(listProjectsQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
    expect(listProjectsQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
  });
});
