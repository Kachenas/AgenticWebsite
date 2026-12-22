import type { FakeReply, ModelProvider } from "@atlas/agent-runtime";

/**
 * Agent evaluation model (AGENTS.md §10). A suite is a versioned dataset of cases for one agent
 * plus deterministic graders. Each case carries reference model replies for `replay` mode, so
 * a suite run is exactly repeatable offline; `live` mode sends the same inputs to a real model.
 */

export interface EvaluationCheck {
  check: string;
  passed: boolean;
  detail: string;
}

export interface EvalCase<Input, Expect> {
  id: string;
  description: string;
  /** Regression categories from AGENTS.md §10 (e.g. `ambiguous-brief`, `prompt-injection`). */
  tags: readonly string[];
  input: Input;
  /** Reference replies used in replay mode, in call order (generate, then repairs). */
  replay: readonly FakeReply[];
  expect: Expect;
}

/** What a case run produced: the agent's final result, normalised for grading and hashing. */
export interface CaseOutput {
  ok: boolean;
  /** Final output (validated) or the classified error. */
  value: unknown;
  calls: number;
}

export interface EvalSuite<Input = unknown, Expect = unknown> {
  id: string;
  agentKey: string;
  datasetVersion: string;
  cases: readonly EvalCase<Input, Expect>[];
  run(input: Input, provider: ModelProvider, model: string): Promise<CaseOutput>;
  grade(testCase: EvalCase<Input, Expect>, output: CaseOutput): EvaluationCheck[];
}

export interface CaseResult {
  caseId: string;
  passed: boolean;
  checks: EvaluationCheck[];
  outputHash: string;
  durationMs: number;
}

export interface SuiteResult {
  suite: string;
  datasetVersion: string;
  agentKey: string;
  agentVersion: string;
  promptVersion: string;
  provider: string;
  model: string;
  mode: "replay" | "live";
  results: CaseResult[];
  passedCount: number;
  /** sha256 over every case's verdict, checks, and output hash (not timings). */
  fingerprint: string;
  startedAt: Date;
  endedAt: Date;
}
