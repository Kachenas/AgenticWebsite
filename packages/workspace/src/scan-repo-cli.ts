// Secret scan of this repository's tracked files (Phase 11): `pnpm security:secrets`.
// Uses the same rules that guard workspace deliveries. Prints path:line (rule), never the value.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { secretRulesIn } from "./secrets.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter((f) => f.length > 0);

const findings: string[] = [];
for (const file of files) {
  const bytes = await readFile(path.join(root, file)).catch(() => null);
  if (!bytes || bytes.length > 2 * 1024 * 1024 || bytes.includes(0)) continue;
  bytes
    .toString("utf8")
    .split("\n")
    .forEach((line, index) => {
      for (const rule of secretRulesIn(line))
        findings.push(`${file}:${String(index + 1)} (${rule})`);
    });
}

if (findings.length > 0) {
  process.stderr.write(
    `Possible secrets in tracked files:\n${findings.map((f) => `- ${f}`).join("\n")}\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`No secrets found in ${String(files.length)} tracked files.\n`);
}
