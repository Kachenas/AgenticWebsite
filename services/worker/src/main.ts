// Worker process entry point (ADR-017): consumes execution jobs and, optionally, serves its
// workspaces to remote clients. Run with EXECUTION_MODE=queue on the API.
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";

import { createAgentRegistry } from "@atlas/agents";
import { createDatabase, insertSpans, upsertHeartbeats } from "@atlas/database";
import {
  COMPONENTS,
  HeartbeatRegistry,
  INSTANCE_ID,
  initTelemetry,
  loggerOptions,
} from "@atlas/observability";
import {
  DEVELOPER_KEY,
  QA_KEY,
  applySecretFiles,
  applyServicePasswords,
  buildExecutionStack,
  createExecutionRuntime,
  registerAgents,
} from "@atlas/orchestrator";
import { connectionFromUrl } from "@atlas/queue";
import { WorkspaceHost } from "@atlas/workspace";
import { pino } from "pino";

import { loadWorkerEnv } from "./env.js";
import { AtlasWorker } from "./worker.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SHUTDOWN_TIMEOUT_MS = 30_000;

let env;
try {
  applySecretFiles(process.env);
  applyServicePasswords(process.env);
  env = loadWorkerEnv();
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\nSee .env.example.\n`,
  );
  process.exit(1);
}

const log = pino(loggerOptions({ level: env.LOG_LEVEL }));
const logger = {
  info: (obj: object, msg: string) => {
    log.info(obj, msg);
  },
  warn: (obj: object, msg: string) => {
    log.warn(obj, msg);
  },
  error: (obj: object, msg: string) => {
    log.error(obj, msg);
  },
};

const database = createDatabase({
  connectionString: env.DATABASE_URL,
  applicationName: "atlas-worker",
  onPoolError: (error) => {
    log.error({ err: error }, "postgres pool error");
  },
});
const telemetry = initTelemetry({
  serviceName: env.OTEL_SERVICE_NAME,
  otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null,
  spanSink: { write: (records) => insertSpans(database.db, records) },
});

const runtime = await createExecutionRuntime(env, REPO_ROOT);
const registry = createAgentRegistry({
  provider: env.AI_PROVIDER,
  model: env.DEVELOPER_MODEL,
  overrides: {
    [DEVELOPER_KEY]: { provider: runtime.codingRuntime.name, model: env.DEVELOPER_MODEL },
    [QA_KEY]: { provider: env.AI_PROVIDER, model: env.QA_MODEL },
  },
});
const agentIds = await registerAgents(database.db, registry);
// Workers never queue work themselves and never decide QA loop steps (the API does).
const stack = buildExecutionStack({
  db: database.db,
  storage: runtime.storage,
  registry,
  agentIds,
  workspaceProvider: runtime.workspaceProvider,
  workspace: runtime.workspace,
  browser: runtime.browser,
  codingRuntime: runtime.codingRuntime,
  qaProvider: runtime.qaProvider,
  templates: runtime.templates,
  developer: runtime.developer,
  qa: runtime.qa,
  logger,
  advanceLoops: false,
});

const worker = new AtlasWorker({
  db: database.db,
  services: stack,
  registration: {
    id: INSTANCE_ID,
    name: env.WORKER_NAME,
    host: hostname(),
    version: env.ATLAS_VERSION,
    capabilities: env.WORKER_CAPABILITIES,
    heartbeatIntervalMs: env.HEARTBEAT_INTERVAL_MS,
  },
  connection: connectionFromUrl(env.REDIS_URL),
  concurrency: env.WORKER_CONCURRENCY,
  logger,
});

const host =
  env.WORKSPACE_HOST_PORT === undefined
    ? null
    : new WorkspaceHost({
        provider: runtime.workspaceProvider,
        secret: env.WORKSPACE_HOST_SECRET ?? "",
        host: env.WORKSPACE_HOST_BIND,
        port: env.WORKSPACE_HOST_PORT,
        log: (message, details) => {
          log.warn(details ?? {}, message);
        },
      });

// Component heartbeats make this instance "live" for the API's run monitor (ADR-014).
const heartbeats = new HeartbeatRegistry(
  { write: (rows) => upsertHeartbeats(database.db, rows) },
  INSTANCE_ID,
  env.HEARTBEAT_INTERVAL_MS,
  (message) => {
    log.warn(message);
  },
);
heartbeats.register(COMPONENTS.worker, () => ({
  status: worker.state.paused ? "degraded" : "ok",
  details: {
    name: env.WORKER_NAME,
    ...worker.state,
    capabilities: env.WORKER_CAPABILITIES.join(","),
  },
}));
if (host) {
  heartbeats.register(COMPONENTS.workspaceHost, () => ({
    status: "ok",
    details: { port: host.port, bind: env.WORKSPACE_HOST_BIND },
  }));
}

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, "worker shutting down");
  const force = setTimeout(() => {
    log.error("graceful shutdown timed out; exiting");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();
  try {
    await worker.stop();
    await host?.close();
    await heartbeats.stop();
    await telemetry.shutdown().catch(() => undefined);
    await database.close();
  } finally {
    clearTimeout(force);
  }
}
process.once("SIGINT", (signal) => void shutdown(signal));
process.once("SIGTERM", (signal) => void shutdown(signal));

heartbeats.start();
await worker.start();
if (host) {
  await host.start();
  log.info({ port: host.port, bind: env.WORKSPACE_HOST_BIND }, "workspace host listening");
}
if (env.CODING_RUNTIME === "fake") {
  log.warn("CODING_RUNTIME=fake: developer runs use a scripted sample; no model is called");
}
if (env.AI_PROVIDER === "fake") {
  log.warn("AI_PROVIDER=fake: QA plans are labelled samples; no model is called");
}
