import {
  EXECUTION_JOB_KINDS,
  executionJobSchema,
  type ExecutionJob,
  type ExecutionJobKind,
} from "@atlas/contracts";
import { DelayedError, Queue, Worker, type ConnectionOptions, type Job } from "bullmq";

/**
 * Execution job queue (ADR-017). One BullMQ queue per job kind, so a worker consumes only the
 * kinds it can run (a worker without Docker never sees developer runs). Jobs carry references
 * only; executing them is decided from persisted state by the consumer.
 *
 * Delivery is at least once: a job id is derived from the run or delivery id, so dispatching the
 * same work twice is ignored while the job exists, and consumers treat work that is no longer
 * queued as already done.
 */

export type { ConnectionOptions } from "bullmq";

export const QUEUE_PREFIX = "atlas";
export const QUEUE_NAMES: Readonly<Record<ExecutionJobKind, string>> = {
  developer_run: "execution-developer-run",
  qa_run: "execution-qa-run",
  delivery_build: "execution-delivery-build",
};

/** Redis connection options from a `redis://` or `rediss://` URL (BullMQ needs no retries cap). */
export function connectionFromUrl(url: string): ConnectionOptions {
  const parsed = new URL(url);
  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    throw new Error("The Redis URL must use redis:// or rediss://");
  }
  const db = parsed.pathname.replace(/^\//, "");
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(db ? { db: Number(db) } : {}),
    ...(parsed.protocol === "rediss:" ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

export const jobIdFor = (job: ExecutionJob): string => `${job.kind}-${job.id}`;

/** Producer side (the API): implements the orchestrator's `ExecutionDispatcher`. */
export class QueueDispatcher {
  private readonly queues: ReadonlyMap<ExecutionJobKind, Queue>;

  constructor(connection: ConnectionOptions, options: { prefix?: string } = {}) {
    this.queues = new Map(
      EXECUTION_JOB_KINDS.map((kind) => [
        kind,
        new Queue(QUEUE_NAMES[kind], {
          connection,
          prefix: options.prefix ?? QUEUE_PREFIX,
          defaultJobOptions: {
            // Retries cover a worker crash before the run is claimed; claimed work is never
            // re-executed (the run is no longer queued).
            attempts: 3,
            backoff: { type: "exponential", delay: 2_000 },
            removeOnComplete: { count: 1_000 },
            removeOnFail: { count: 5_000 },
          },
        }),
      ]),
    );
  }

  async dispatch(job: ExecutionJob): Promise<void> {
    const valid = executionJobSchema.parse(job);
    const queue = this.queues.get(valid.kind);
    if (!queue) throw new Error(`No queue for ${valid.kind}`);
    await queue.add(valid.kind, valid, { jobId: jobIdFor(valid) });
  }

  /** Waiting, active, delayed, and failed jobs per kind (monitoring). */
  async counts(): Promise<Record<ExecutionJobKind, Record<string, number>>> {
    const entries = await Promise.all(
      [...this.queues].map(
        async ([kind, queue]) =>
          [kind, await queue.getJobCounts("waiting", "active", "delayed", "failed")] as const,
      ),
    );
    return Object.fromEntries(entries) as Record<ExecutionJobKind, Record<string, number>>;
  }

  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}

export interface ConsumerOptions {
  connection: ConnectionOptions;
  /** Key prefix; tests use their own to stay isolated. */
  prefix?: string;
  kinds: readonly ExecutionJobKind[];
  /** Jobs executed at once per kind. */
  concurrency: number;
  /**
   * Execute the job; false when it was a no-op (already done or not runnable), "defer" to put
   * it back on the queue for later (e.g. this worker is disabled).
   */
  handle: (job: ExecutionJob) => Promise<boolean | "defer">;
  /** Delay before a deferred job is offered again. */
  deferMs?: number;
  onError?: (error: unknown, job: ExecutionJob | null) => void;
}

/** Consumer side (a worker). Invalid payloads are dropped, never executed. */
export class QueueConsumers {
  private readonly workers: Worker[];

  constructor(private readonly options: ConsumerOptions) {
    this.workers = options.kinds.map(
      (kind) =>
        new Worker(
          QUEUE_NAMES[kind],
          async (job: Job, token?: string) => {
            const parsed = executionJobSchema.safeParse(job.data);
            if (!parsed.success || parsed.data.kind !== kind) {
              options.onError?.(new Error("invalid job payload"), null);
              return { executed: false, reason: "invalid payload" };
            }
            const outcome = await options.handle(parsed.data);
            if (outcome === "defer") {
              // Back to the queue untouched; another (or this, re-enabled) worker takes it later.
              await job.moveToDelayed(Date.now() + (options.deferMs ?? 5_000), token);
              throw new DelayedError();
            }
            return { executed: outcome };
          },
          {
            connection: options.connection,
            prefix: options.prefix ?? QUEUE_PREFIX,
            concurrency: options.concurrency,
            autorun: false,
            // Long agent runs keep their lock renewed; a crashed worker's job becomes stalled
            // and is re-delivered, where the persisted run state turns it into a no-op.
            lockDuration: 60_000,
          },
        ),
    );
    for (const worker of this.workers) {
      worker.on("failed", (job, error) => {
        const data = executionJobSchema.safeParse(job?.data);
        options.onError?.(error, data.success ? data.data : null);
      });
      worker.on("error", (error) => {
        options.onError?.(error, null);
      });
    }
  }

  start(): void {
    for (const worker of this.workers) void worker.run();
  }

  /** Stop taking jobs (draining or disabled); current jobs finish. */
  async pause(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.pause(true)));
  }

  resume(): void {
    for (const worker of this.workers) void worker.resume();
  }

  /** Close after current jobs finish (or immediately when `force`). */
  async close(force = false): Promise<void> {
    await Promise.all(this.workers.map((w) => w.close(force)));
  }

  get kinds(): readonly ExecutionJobKind[] {
    return this.options.kinds;
  }
}
