import type { ExecutionJob, ExecutionJobKind, WorkerStatus } from "@atlas/contracts";
import {
  cancelRequested,
  getWorker,
  registerWorker,
  setWorkerStatus,
  touchWorker,
  type AtlasDatabase,
  type WorkerRegistration,
} from "@atlas/database";
import type {
  DeveloperExecutionService,
  Logger,
  QaService,
  WebsiteFactory,
} from "@atlas/orchestrator";
import { QueueConsumers, type ConnectionOptions } from "@atlas/queue";

/**
 * An execution worker (ADR-017). It registers itself, consumes the queues of the job kinds it
 * can run, and executes each job with the same services the API uses, deciding from persisted
 * state whether there is anything to do (duplicate deliveries are no-ops). It beats every
 * interval: the owner can disable it (it pauses; running jobs finish) and the API's run monitor
 * fails its runs if it stops beating. Cancellation requests from the API are polled.
 */

export interface WorkerServices {
  developer: Pick<
    DeveloperExecutionService,
    "executeQueued" | "inFlightRunIds" | "cancel" | "shutdown"
  >;
  qa: Pick<QaService, "executeQueued" | "inFlightRunIds" | "cancelRun" | "shutdown">;
  factory: Pick<WebsiteFactory, "buildQueued" | "shutdown">;
}

export interface AtlasWorkerOptions {
  db: AtlasDatabase;
  services: WorkerServices;
  registration: WorkerRegistration;
  connection: ConnectionOptions;
  /** Queue key prefix (tests isolate themselves with their own). */
  queuePrefix?: string;
  concurrency: number;
  /** How often cancellation requests are checked. */
  cancelPollMs?: number;
  logger: Logger;
}

export class AtlasWorker {
  private consumers: QueueConsumers | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private cancelPoll: ReturnType<typeof setInterval> | null = null;
  private status: WorkerStatus = "active";
  private paused = false;
  private consuming = false;
  private activeJobs = 0;
  private stopping = false;

  constructor(private readonly options: AtlasWorkerOptions) {}

  get id(): string {
    return this.options.registration.id;
  }

  get kinds(): readonly ExecutionJobKind[] {
    return this.options.registration.capabilities;
  }

  async start(): Promise<void> {
    const { db, registration, logger } = this.options;
    const row = await registerWorker(db, registration);
    this.status = row.status;
    this.consumers = new QueueConsumers({
      connection: this.options.connection,
      ...(this.options.queuePrefix ? { prefix: this.options.queuePrefix } : {}),
      kinds: registration.capabilities,
      concurrency: this.options.concurrency,
      handle: (job) => this.handle(job),
      onError: (error, job) => {
        logger.error({ err: error, job }, "execution job failed");
      },
    });
    if (this.status === "disabled") {
      this.paused = true;
      logger.warn({ workerId: this.id }, "worker is disabled by the owner; waiting");
    } else {
      this.consumers.start();
      this.consuming = true;
    }
    this.heartbeat = setInterval(() => void this.beat(), registration.heartbeatIntervalMs);
    this.heartbeat.unref();
    this.cancelPoll = setInterval(
      () => void this.pollCancellations(),
      this.options.cancelPollMs ?? 1_000,
    );
    this.cancelPoll.unref();
    logger.info(
      { workerId: this.id, name: registration.name, capabilities: registration.capabilities },
      "worker registered",
    );
  }

  /** Execute one job; false when there was nothing to do (already done, taken, or cancelled). */
  async handle(job: ExecutionJob): Promise<boolean | "defer"> {
    if (!this.kinds.includes(job.kind)) {
      this.options.logger.warn({ job }, "refused a job kind this worker does not run");
      return false;
    }
    // Authoritative check per job: a worker the owner disabled (or that is draining) never
    // executes work, even if a job reached it before it paused.
    const registered = await getWorker(this.options.db, this.id);
    if (registered?.status !== "active" || this.stopping) return "defer";
    this.activeJobs++;
    try {
      const { developer, qa, factory } = this.options.services;
      switch (job.kind) {
        case "developer_run":
          return await developer.executeQueued(job.id, this.id);
        case "qa_run":
          return await qa.executeQueued(job.id, this.id);
        case "delivery_build":
          return await factory.buildQueued(job.id, job.correlationId, this.id);
      }
    } finally {
      this.activeJobs--;
    }
  }

  /** Report liveness and follow the owner's enable/disable decision. */
  async beat(): Promise<void> {
    if (this.stopping) return;
    try {
      const status = await touchWorker(this.options.db, this.id, this.activeJobs);
      if (status === null) {
        // Deleted from the registry: register again.
        this.status = (await registerWorker(this.options.db, this.options.registration)).status;
      } else {
        this.status = status;
      }
      if (this.status === "disabled" && !this.paused) {
        this.paused = true;
        await this.consumers?.pause();
        this.options.logger.warn({ workerId: this.id }, "worker disabled by the owner: paused");
      } else if (this.status === "active" && this.paused) {
        this.paused = false;
        if (this.consumers && !this.consuming) {
          this.consumers.start();
          this.consuming = true;
        } else {
          this.consumers?.resume();
        }
        this.options.logger.info({ workerId: this.id }, "worker enabled: consuming jobs");
      }
    } catch (error) {
      this.options.logger.warn({ err: error }, "worker heartbeat failed");
    }
  }

  private async pollCancellations(): Promise<void> {
    const { developer, qa } = this.options.services;
    const running = [...developer.inFlightRunIds(), ...qa.inFlightRunIds()];
    if (running.length === 0) return;
    try {
      for (const runId of await cancelRequested(this.options.db, running)) {
        this.options.logger.info({ runId }, "cancelling run on request");
        if (developer.inFlightRunIds().includes(runId)) await developer.cancel(runId);
        else await qa.cancelRun(runId);
      }
    } catch (error) {
      this.options.logger.warn({ err: error }, "cancellation poll failed");
    }
  }

  get state(): { status: WorkerStatus; paused: boolean; activeJobs: number } {
    return { status: this.status, paused: this.paused, activeJobs: this.activeJobs };
  }

  /**
   * Drain: stop taking jobs, interrupt running work (recorded as interrupted and retryable, as on
   * any restart), close the consumers, and record a clean stop.
   */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const { db, services, logger } = this.options;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.cancelPoll) clearInterval(this.cancelPoll);
    await setWorkerStatus(db, this.id, "draining", { onlyFrom: ["active"] }).catch(() => null);
    await this.consumers?.pause().catch(() => undefined);
    await Promise.allSettled([
      services.developer.shutdown(),
      services.qa.shutdown(),
      services.factory.shutdown(),
    ]);
    await this.consumers?.close().catch(() => undefined);
    await setWorkerStatus(db, this.id, "stopped", { onlyFrom: ["active", "draining"] }).catch(
      () => null,
    );
    logger.info({ workerId: this.id }, "worker stopped");
  }
}
