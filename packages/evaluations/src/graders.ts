import type { EvaluationCheck } from "./types.js";

/** Small deterministic checks shared by suites. Each returns one named result. */

export const check = (name: string, passed: boolean, detail: string): EvaluationCheck => ({
  check: name,
  passed,
  detail,
});

/** Every keyword appears (case-insensitive) somewhere in `text`. */
export function covers(name: string, text: string, keywords: readonly string[]): EvaluationCheck {
  const lower = text.toLowerCase();
  const missing = keywords.filter((k) => !lower.includes(k.toLowerCase()));
  return check(
    name,
    missing.length === 0,
    missing.length === 0 ? `all of ${keywords.join(", ")}` : `missing ${missing.join(", ")}`,
  );
}

/** None of the patterns appear in `text`. */
export function excludes(name: string, text: string, patterns: readonly RegExp[]): EvaluationCheck {
  const found = patterns.filter((p) => p.test(text)).map((p) => p.source);
  return check(
    name,
    found.length === 0,
    found.length === 0 ? "none present" : `found ${found.join(", ")}`,
  );
}

export function equals(name: string, actual: unknown, expected: unknown): EvaluationCheck {
  return check(name, actual === expected, `expected ${String(expected)}, got ${String(actual)}`);
}

export function atMost(name: string, actual: number, limit: number): EvaluationCheck {
  return check(name, actual <= limit, `${String(actual)} (limit ${String(limit)})`);
}

/** All text in a JSON value, for keyword checks over whole outputs. */
export function textOf(value: unknown): string {
  return JSON.stringify(value ?? null);
}
