/**
 * Best-effort redaction for persisted summaries (PROJECT.md §8: never log credentials).
 * Workspaces receive no Atlas secrets, but project files or command output may contain some.
 */
const PATTERNS: readonly [RegExp, string][] = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/sk-[A-Za-z0-9]{20,}/g, "[REDACTED]"],
  [/AKIA[0-9A-Z]{16}/g, "[REDACTED]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED]"],
  [/xox[abprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED]"],
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    "[REDACTED PRIVATE KEY]",
  ],
  [
    /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
    "$1$2[REDACTED]",
  ],
  [
    /(postgres(?:ql)?|redis|mysql|mongodb(?:\+srv)?):\/\/([^:@/\s]+):([^@/\s]+)@/gi,
    "$1://$2:[REDACTED]@",
  ],
];

export function redact(text: string): string {
  let result = text;
  for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
  return result;
}

/** Last `max` characters, redacted first so a secret cut by the slice is still caught. */
export function tail(text: string, max = 500): string {
  const clean = redact(text);
  return clean.length > max ? clean.slice(-max) : clean;
}
