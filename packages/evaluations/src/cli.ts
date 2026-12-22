// `pnpm eval`: run every agent evaluation suite and store the results (AGENTS.md §10, ADR-014).
//
//   pnpm eval                 replay mode (offline, free, exactly repeatable); stores results
//   pnpm eval -- --no-store   print only
//   pnpm eval -- --live       real model; also needs ATLAS_EVAL_ALLOW_LIVE=1 (costs money)
import { parseArgs } from "node:util";

import { AnthropicProvider, tracedProvider } from "@atlas/agent-runtime";
import { createDatabase } from "@atlas/database";

import { runSuite } from "./runner.js";
import { storeSuiteResult } from "./store.js";
import { SUITES } from "./suites/index.js";

const { values } = parseArgs({
  // pnpm forwards a literal "--" before script arguments.
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    live: { type: "boolean", default: false },
    "no-store": { type: "boolean", default: false },
    suite: { type: "string" },
    model: { type: "string", default: process.env["PM_MODEL"] ?? "claude-opus-5-5" },
  },
});
const out = (line: string) => process.stdout.write(`${line}\n`);

if (values.live && process.env["ATLAS_EVAL_ALLOW_LIVE"] !== "1") {
  process.stderr.write(
    "Live evaluation calls a paid model. Set ATLAS_EVAL_ALLOW_LIVE=1 to confirm, or omit --live.\n",
  );
  process.exit(2);
}

const suites = SUITES.filter((s) => !values.suite || s.id === values.suite);
if (suites.length === 0) {
  process.stderr.write(`Unknown suite ${String(values.suite)}\n`);
  process.exit(2);
}
const databaseUrl = process.env["DATABASE_URL"];
const db =
  values["no-store"] || !databaseUrl
    ? null
    : createDatabase({ connectionString: databaseUrl, applicationName: "atlas-eval" });

let failed = 0;
try {
  for (const suite of suites) {
    const result = await runSuite(suite, {
      mode: values.live ? "live" : "replay",
      model: values.model,
      ...(values.live ? { provider: tracedProvider(new AnthropicProvider()) } : {}),
    });
    failed += result.results.length - result.passedCount;
    out(
      `${suite.id} (${result.datasetVersion}, prompt ${result.promptVersion}, ${result.mode}): ${String(result.passedCount)}/${String(result.results.length)} passed  fingerprint ${result.fingerprint.slice(0, 12)}`,
    );
    for (const r of result.results) {
      out(`  ${r.passed ? "pass" : "FAIL"}  ${r.caseId}`);
      for (const c of r.checks.filter((c) => !c.passed)) out(`        ${c.check}: ${c.detail}`);
    }
    if (db) {
      const stored = await storeSuiteResult(db.db, result);
      out(`  stored as evaluation run ${stored.id}`);
    }
  }
  if (!db) out(databaseUrl ? "(not stored: --no-store)" : "(not stored: DATABASE_URL is not set)");
} finally {
  await db?.close();
}
process.exitCode = failed > 0 ? 1 : 0;
