import { describe, expect, it } from "vitest";

import { redact, tail } from "./redact.js";

// Fake credentials are assembled at runtime so no file contains one verbatim (the repository
// secret scan, `pnpm security:secrets`, stays clean without exceptions).
const fakeAnthropic = ["sk", "ant", "api03", "abcdefghijklmnop"].join("-");
const fakeAws = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const keyBlock = (edge: "BEGIN" | "END") => `-----${edge} RSA PRIVATE KEY-----`;

describe("redact", () => {
  it("removes common credential shapes", () => {
    const input = [
      `ANTHROPIC_API_KEY=${fakeAnthropic}`,
      `aws ${fakeAws}`,
      "token ghp_abcdefghijklmnopqrstuvwxyz0123",
      'password: "hunter2"',
      "postgresql://atlas:change-me@127.0.0.1:5442/atlas",
      `${keyBlock("BEGIN")}\nMIIE\n${keyBlock("END")}`,
    ].join("\n");
    const output = redact(input);
    for (const secret of ["sk-ant-api03", fakeAws, "ghp_abc", "hunter2", "change-me", "MIIE"]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("postgresql://atlas:[REDACTED]@127.0.0.1");
  });

  it("leaves ordinary output alone and redacts before truncating", () => {
    expect(redact("Tests: 3 passed")).toBe("Tests: 3 passed");
    const text = `${"x".repeat(600)} ${fakeAnthropic}`;
    expect(tail(text, 20)).not.toContain("abcdefghijklmnop");
  });
});
