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
