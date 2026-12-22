import type { ExecutionJob } from "@atlas/contracts";

/**
 * Where agent work executes (ADR-017). Without a dispatcher, services execute runs in their own
 * process (`EXECUTION_MODE=inline`, the local default). With one, they persist the run and hand
 * a reference-only job to the queue, and a worker executes it (`EXECUTION_MODE=queue`).
 */
export interface ExecutionDispatcher {
  dispatch(job: ExecutionJob): Promise<void>;
}

export class DispatchError extends Error {
  override readonly name = "DispatchError";
}
