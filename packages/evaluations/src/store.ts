import { insertEvaluationRun, type AtlasDatabase, type EvaluationRunRow } from "@atlas/database";

import type { SuiteResult } from "./types.js";

/** Persist a suite result (run + every case) in one transaction. */
export function storeSuiteResult(
  db: AtlasDatabase,
  result: SuiteResult,
): Promise<EvaluationRunRow> {
  return db.transaction((tx) =>
    insertEvaluationRun(
      tx,
      {
        suite: result.suite,
        datasetVersion: result.datasetVersion,
        agentKey: result.agentKey,
        agentVersion: result.agentVersion,
        promptVersion: result.promptVersion,
        provider: result.provider,
        model: result.model,
        mode: result.mode,
        caseCount: result.results.length,
        passedCount: result.passedCount,
        fingerprint: result.fingerprint,
        startedAt: result.startedAt,
        endedAt: result.endedAt,
      },
      result.results.map((r) => ({
        caseId: r.caseId,
        passed: r.passed,
        checks: r.checks.map((c) => ({ ...c })),
        outputHash: r.outputHash,
        durationMs: r.durationMs,
      })),
    ),
  );
}
