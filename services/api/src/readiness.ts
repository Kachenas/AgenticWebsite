import type { Readiness } from "@atlas/contracts";

/** A dependency probe; resolves when healthy, rejects otherwise. */
export type ReadinessCheck = () => Promise<void>;

export const DEFAULT_CHECK_TIMEOUT_MS = 2_000;

class CheckTimeoutError extends Error {
  override readonly name = "CheckTimeoutError";
}

async function withTimeout(check: ReadinessCheck, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new CheckTimeoutError(`timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([check(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ReadinessFailure {
  name: string;
  error: unknown;
}

/**
 * Run all checks concurrently with a per-check timeout. The response exposes only `timeout` or
 * `unavailable`; raw errors (which may contain hostnames or connection details) go to `onFailure`
 * for server-side logging.
 */
export async function evaluateReadiness(
  checks: Readonly<Record<string, ReadinessCheck>>,
  options: { timeoutMs?: number; onFailure?: (failure: ReadinessFailure) => void } = {},
): Promise<Readiness> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  type CheckResult = Readiness["checks"][string];

  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]): Promise<[string, CheckResult]> => {
      const started = performance.now();
      try {
        await withTimeout(check, timeoutMs);
        return [name, { status: "up", latencyMs: elapsed(started) }];
      } catch (error) {
        options.onFailure?.({ name, error });
        return [
          name,
          {
            status: "down",
            latencyMs: elapsed(started),
            error: error instanceof CheckTimeoutError ? "timeout" : "unavailable",
          },
        ];
      }
    }),
  );

  const results: Record<string, CheckResult> = {};
  for (const [name, result] of entries) results[name] = result;
  const ready = entries.every(([, result]) => result.status === "up");
  return { status: ready ? "ready" : "not_ready", checks: results };
}

function elapsed(started: number): number {
  return Math.round((performance.now() - started) * 100) / 100;
}
