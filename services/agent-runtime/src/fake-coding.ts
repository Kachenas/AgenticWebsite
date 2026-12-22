import {
  ZERO_USAGE,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingRuntime,
  type CodingToolResult,
} from "./coding.js";
import { ProviderError } from "./provider.js";

export const FAKE_CODING_RUNTIME = "fake-coding";

export interface FakeCodingContext {
  request: CodingRunRequest;
  /** Invoke an offered tool by its Atlas name, exactly as a real runtime would. */
  call: (name: string, input: unknown) => Promise<CodingToolResult>;
}

/** Returns the run's structured output, or a partial result override. */
export type FakeCodingScript = (context: FakeCodingContext) => Promise<unknown>;

/**
 * Deterministic coding runtime for tests and offline development (`CODING_RUNTIME=fake`). It never
 * calls a model: a script drives the same authorized tools a real runtime would receive.
 */
export class FakeCodingRuntime implements CodingRuntime {
  readonly name = FAKE_CODING_RUNTIME;
  readonly capabilities = {
    cancellation: true,
    usageReporting: false,
    budgetLimit: false,
    structuredOutput: true,
  };
  readonly requests: CodingRunRequest[] = [];

  constructor(private readonly script: FakeCodingScript) {}

  async run(request: CodingRunRequest): Promise<CodingRunResult> {
    this.requests.push(request);
    const started = performance.now();
    let calls = 0;
    const assertActive = () => {
      if (request.signal?.aborted) {
        throw new ProviderError("cancelled", "cancelled", false, "The coding run was cancelled");
      }
    };
    const context: FakeCodingContext = {
      request,
      call: async (name, input) => {
        assertActive();
        if (calls >= request.maxTurns) {
          throw new ProviderError(
            "bad_request",
            "validation_error",
            false,
            "Fake runtime exceeded maxTurns",
          );
        }
        calls += 1;
        const tool = request.tools.find((t) => t.name === name);
        // A real model can only call offered tools; mirror the runtime's refusal.
        if (!tool) return { isError: true, text: `Tool ${name} is not available` };
        const result = await tool.invoke(input);
        assertActive();
        return result;
      },
    };
    assertActive();
    // Like a real runtime, stop as soon as the run is aborted, even mid-script.
    const aborted = new Promise<never>((_resolve, reject) => {
      request.signal?.addEventListener(
        "abort",
        () => {
          reject(
            new ProviderError("cancelled", "cancelled", false, "The coding run was cancelled"),
          );
        },
        { once: true },
      );
    });
    aborted.catch(() => undefined);
    const output = await Promise.race([this.script(context), aborted]);
    assertActive();
    return {
      output,
      stopReason: "completed",
      turns: calls + 1,
      usage: ZERO_USAGE,
      reportedCostUsd: 0,
      servedModel: request.model,
      durationMs: Math.round(performance.now() - started),
      errors: [],
    };
  }
}
