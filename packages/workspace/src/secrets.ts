import type { WorkspaceProvider } from "./provider.js";

/**
 * Secret detection in workspace repositories (Phase 11). High-confidence rules only: a finding
 * blocks a delivery or a task, so false positives must be rare. Findings carry the file, line,
 * and rule; the matched value is never returned, stored, or logged.
 *
 * `git grep` runs inside the container as a prefilter (case-insensitive, POSIX ERE); the
 * JavaScript patterns below decide what is a finding.
 */

export interface SecretRule {
  id: string;
  description: string;
  /** Authoritative pattern, applied on the host to each prefiltered line. */
  pattern: RegExp;
  /** POSIX ERE prefilter for `git grep -i -E`. */
  grep: string;
}

export const SECRET_RULES: readonly SecretRule[] = [
  {
    id: "anthropic-api-key",
    description: "Anthropic API key",
    pattern: /sk-ant-[A-Za-z0-9_-]{20,}/,
    grep: "sk-ant-[a-z0-9_-]{20,}",
  },
  {
    id: "openai-api-key",
    description: "OpenAI API key",
    pattern: /sk-(?:proj-)?[A-Za-z0-9]{32,}/,
    grep: "sk-(proj-)?[a-z0-9]{32,}",
  },
  {
    id: "aws-access-key-id",
    description: "AWS access key id",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    grep: "(akia|asia)[0-9a-z]{16}",
  },
  {
    id: "github-token",
    description: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/,
    grep: "(gh[pousr]_[a-z0-9]{36,}|github_pat_[a-z0-9_]{22,})",
  },
  {
    id: "slack-token",
    description: "Slack token",
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
    grep: "xox[abprs]-[a-z0-9-]{10,}",
  },
  {
    id: "stripe-secret-key",
    description: "Stripe live secret key",
    pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/,
    grep: "(sk|rk)_live_[a-z0-9]{20,}",
  },
  {
    id: "private-key",
    description: "Private key block",
    pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
    grep: "-----begin ([a-z]+ )*private key-----",
  },
  {
    id: "connection-string-password",
    description: "Connection string with an embedded password",
    // A `${VARIABLE}` reference (Compose, shell) is not a literal password.
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:@/\s]+:(?!\$\{)[^@/\s]{12,}@/i,
    grep: "(postgres|postgresql|mysql|mongodb|mongodb\\+srv|redis|amqp)://[^:@/[:space:]]+:[^@/[:space:]]{12,}@",
  },
  {
    id: "assigned-credential",
    description: "Long literal assigned to a key, token, or secret",
    pattern:
      /\b(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|private[_-]?token)["']?\s*[:=]\s*["'][A-Za-z0-9/+_=-]{24,}["']/i,
    grep: "(api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|private[_-]?token)[\"']?[[:space:]]*[:=][[:space:]]*[\"'][a-z0-9/+_=-]{24,}[\"']",
  },
];

export interface SecretFinding {
  path: string;
  line: number;
  rule: string;
}

/** Rule ids matching one line of text (host-side, authoritative). */
export function secretRulesIn(text: string): string[] {
  return SECRET_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => rule.id);
}

/** Parse `git grep -n -z <rev>` output (`rev:path\0line\0content`) into findings. */
export function parseSecretGrep(output: string, rev: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const record of output.split("\n")) {
    const [location, lineText, ...rest] = record.split("\0");
    if (location === undefined || lineText === undefined || rest.length === 0) continue;
    const file = location.startsWith(`${rev}:`) ? location.slice(rev.length + 1) : location;
    const line = Number(lineText);
    for (const rule of secretRulesIn(rest.join("\0"))) {
      findings.push({ path: file, line, rule });
    }
  }
  return findings;
}

/**
 * Scan a commit (or tree-ish) of the repository at `repoDir` for secrets. Binary files are
 * skipped. `paths` limits the scan (for example to the files a run changed).
 */
export async function scanForSecrets(
  provider: WorkspaceProvider,
  workspaceId: string,
  repoDir: string,
  rev: string,
  paths: readonly string[] = [],
): Promise<SecretFinding[]> {
  const result = await provider.execute(workspaceId, {
    argv: [
      "git",
      "-C",
      repoDir,
      "grep",
      "-I",
      "-i",
      "-n",
      "-z",
      "-E",
      ...SECRET_RULES.flatMap((rule) => ["-e", rule.grep]),
      rev,
      ...(paths.length > 0 ? ["--", ...paths] : []),
    ],
    cwd: provider.containerRoot,
    timeoutMs: 60_000,
    maxOutputBytes: 1024 * 1024,
  });
  // git grep exits 1 when nothing matches.
  if (result.exitCode === 1) return [];
  if (result.exitCode !== 0) {
    throw new Error(`secret scan failed (exit ${String(result.exitCode)})`);
  }
  return parseSecretGrep(result.stdout, rev);
}
