import { createHash } from "node:crypto";

import { FakeProvider, type ModelProvider } from "@atlas/agent-runtime";
import { createAgentRegistry } from "@atlas/agents";

import type { CaseResult, EvalSuite, SuiteResult } from "./types.js";

export interface RunSuiteOptions {
  mode: "replay" | "live";
  /** Live mode: the real provider. Replay mode ignores it and replays each case's replies. */
  provider?: ModelProvider;
  model: string;
  /** Tests: a fixed clock makes timestamps reproducible. */
  now?: () => Date;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Run every case of a suite and grade it. In replay mode each case gets a fresh fake provider
 * scripted with its reference replies (zero usage), so results are byte-for-byte repeatable.
 */
export async function runSuite(suite: EvalSuite, options: RunSuiteOptions): Promise<SuiteResult> {
  const liveProvider = options.provider;
  if (options.mode === "live" && !liveProvider) throw new Error("Live evaluation needs a provider");
  const now = options.now ?? (() => new Date());
  const registry = createAgentRegistry({ provider: "fake", model: options.model });
  const definition = registry.get(suite.agentKey as Parameters<typeof registry.get>[0]);
  const startedAt = now();
  const results: CaseResult[] = [];

  for (const testCase of suite.cases) {
    const provider =
      options.mode === "live" && liveProvider
        ? liveProvider
        : new FakeProvider([...testCase.replay], {
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          });
    const started = performance.now();
    let output;
    try {
      output = await suite.run(testCase.input, provider, options.model);
    } catch (error) {
      // A thrown error is itself a failure-handling defect: agents must return classified errors.
      output = {
        ok: false,
        value: { thrown: error instanceof Error ? error.message : String(error) },
        calls: 0,
      };
    }
    const checks = suite.grade(testCase, output);
    results.push({
      caseId: testCase.id,
      passed: checks.every((c) => c.passed),
      checks,
      outputHash: sha256(JSON.stringify(output.value ?? null)),
      durationMs: Math.round(performance.now() - started),
    });
  }

  const fingerprint = sha256(
    JSON.stringify(
      results.map(({ caseId, passed, checks, outputHash }) => ({
        caseId,
        passed,
        checks,
        outputHash,
      })),
    ),
  );
  return {
    suite: suite.id,
    datasetVersion: suite.datasetVersion,
    agentKey: suite.agentKey,
    agentVersion: definition.version,
    promptVersion: definition.promptVersion,
    provider: options.mode === "replay" ? "replay" : (options.provider?.name ?? "unknown"),
    model: options.model,
    mode: options.mode,
    results,
    passedCount: results.filter((r) => r.passed).length,
    fingerprint,
    startedAt,
    endedAt: now(),
  };
}
