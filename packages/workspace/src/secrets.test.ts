import { describe, expect, it } from "vitest";

import { SECRET_RULES, parseSecretGrep, secretRulesIn } from "./secrets.js";

// Fake credentials are assembled at runtime so this file never contains one verbatim.
const fake = {
  anthropic: ["sk", "ant", "api03", "A".repeat(30)].join("-"),
  aws: `AKIA${"Q".repeat(16)}`,
  github: `ghp_${"a1".repeat(18)}`,
  key: ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
  url: "postgres://atlas:" + "x9".repeat(8) + "@db.example.com/app",
  assigned: `const API_KEY = "${"Zz09".repeat(8)}";`,
};

describe("secret rules", () => {
  it.each(Object.entries(fake))("detects a %s", (_name, text) => {
    expect(secretRulesIn(text).length).toBeGreaterThan(0);
  });

  it("ignores placeholders, short dev passwords, and ordinary code", () => {
    for (const text of [
      "ANTHROPIC_API_KEY=",
      "DATABASE_URL=postgres://atlas:atlas@localhost:5442/atlas",
      'const apiKey = process.env["API_KEY"];',
      "password: z.string().min(12)",
      "APP_KEY=base64:" + "A".repeat(43) + "=",
      "skip-anticipation is a word",
      "DATABASE_URL: postgresql://atlas:${POSTGRES_PASSWORD:-change-me}@postgres:5432/atlas",
    ]) {
      expect(secretRulesIn(text), text).toEqual([]);
    }
  });

  it("parses git grep -z output into findings without the matched value", () => {
    const output = [
      `abc123:src/config.js\u000012\u0000${fake.assigned}`,
      `abc123:docs/readme.md\u00003\u0000no secret here`,
      `abc123:keys/id_rsa\u00001\u0000${fake.key}`,
    ].join("\n");
    const findings = parseSecretGrep(output, "abc123");
    expect(findings).toEqual([
      { path: "src/config.js", line: 12, rule: "assigned-credential" },
      { path: "keys/id_rsa", line: 1, rule: "private-key" },
    ]);
    expect(JSON.stringify(findings)).not.toContain("Zz09");
  });

  it("has a prefilter for every rule", () => {
    for (const rule of SECRET_RULES) expect(rule.grep.length).toBeGreaterThan(5);
  });
});
