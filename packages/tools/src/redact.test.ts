import { describe, expect, it } from "vitest";

import { redact, tail } from "./redact.js";

describe("redact", () => {
  it("removes common credential shapes", () => {
    const input = [
      "ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop",
      "aws AKIAABCDEFGHIJKLMNOP",
      "token ghp_abcdefghijklmnopqrstuvwxyz0123",
      'password: "hunter2"',
      "postgresql://atlas:change-me@127.0.0.1:5442/atlas",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const output = redact(input);
    for (const secret of [
      "sk-ant-api03",
      "AKIAABCDEFGHIJKLMNOP",
      "ghp_abc",
      "hunter2",
      "change-me",
      "MIIE",
    ]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("postgresql://atlas:[REDACTED]@127.0.0.1");
  });

  it("leaves ordinary output alone and redacts before truncating", () => {
    expect(redact("Tests: 3 passed")).toBe("Tests: 3 passed");
    const text = `${"x".repeat(600)} sk-ant-api03-abcdefghijklmnop`;
    expect(tail(text, 20)).not.toContain("abcdefghijklmnop");
  });
});
