import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createModelProvider } from "./providers.js";

describe("createModelProvider('fake')", () => {
  it("asks questions first, returns a plan once answers exist, and reports zero usage", async () => {
    const provider = createModelProvider("fake");
    const base = {
      model: "claude-opus-5-5",
      effort: "high" as const,
      system: "s",
      outputSchema: z.object({}),
      maxOutputTokens: 1000,
    };
    const first = await provider.generateStructured({
      ...base,
      messages: [{ role: "user", text: "<brief>x</brief>" }],
    });
    const second = await provider.generateStructured({
      ...base,
      messages: [{ role: "user", text: '<brief>x</brief>\n<answers round="1"></answers>' }],
    });

    expect(JSON.parse(first.text)).toMatchObject({ kind: "clarification_needed" });
    expect(JSON.parse(second.text)).toMatchObject({ kind: "plan" });
    expect(first.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(provider.name).toBe("fake");
  }, 10_000);
});

describe("createQaModelProvider('fake')", () => {
  it("returns a sample plan covering the criteria in the prompt", async () => {
    const { buildQaPlanPrompt, validateTestPlan } = await import("@atlas/agents");
    const { testPlanSchema } = await import("@atlas/contracts");
    const { createQaModelProvider, criteriaFromQaPrompt } = await import("./providers.js");
    const criteria = ["Rooms are listed with prices", "Works on mobile"];
    const prompt = buildQaPlanPrompt({
      task: { planKey: "T1", title: "Rooms", description: "" },
      acceptanceCriteria: criteria,
      changedFiles: [],
      excerpts: [],
      openDefects: [],
    });
    expect(criteriaFromQaPrompt(prompt)).toEqual(criteria);
    const result = await createQaModelProvider("fake").generateStructured({
      model: "m",
      effort: "low",
      system: "s",
      messages: [{ role: "user", text: prompt }],
      outputSchema: testPlanSchema,
      maxOutputTokens: 1_000,
    });
    expect(
      validateTestPlan(result.text, { acceptanceCriteria: criteria, requiredCaseKeys: [] }).ok,
    ).toBe(true);
  });
});
