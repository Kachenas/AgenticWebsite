// API process entry point: wires real dependencies and handles graceful shutdown.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { tracedCodingRuntime, tracedProvider } from "@atlas/agent-runtime";
import { createAgentRegistry } from "@atlas/agents";
import {
  createDatabase,
  createProjectRepository,
  failInterruptedRuns,
  insertSpans,
  listStreamEventsAfter,
  liveInstanceIds,
  maxEventSequences,
  upsertHeartbeats,
} from "@atlas/database";
import {
  COMPONENTS,
  HeartbeatRegistry,
  INSTANCE_ID,
  initTelemetry,
  withoutRoutineReads,
} from "@atlas/observability";
import {
  DEVELOPER_KEY,
  DeveloperExecutionService,
  DocumentStore,
  QA_KEY,
  QaService,
  RunMonitor,
  TaskService,
  WebsiteFactory,
  WorkflowEngine,
  WorkspaceService,
  createCheckpointer,
  registerAgents,
} from "@atlas/orchestrator";
import { LocalFileStorage } from "@atlas/storage";
import {
  DEFAULT_TEMPLATES_DIR,
  LOCAL_WORKSPACE_ENVIRONMENT,
  TemplateCatalog,
} from "@atlas/templates";
import { DockerBrowserRunner, LocalDockerWorkspaceProvider } from "@atlas/workspace";
import { Redis } from "ioredis";

import { buildApp, createLoggerOptions } from "./app.js";
import { LocalPreviewServer } from "./factory/preview-server.js";
import { EnvValidationError, loadEnv, type ApiEnv } from "./env.js";
import {
  createCodingRuntime,
  createModelProvider,
  createQaModelProvider,
} from "./planning/providers.js";
import { WorkflowQueries } from "./workflows/queries.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;
/** Repository root, from either `src/` or `dist/` of services/api. */
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function readEnv(): ApiEnv {
  try {
    return loadEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      process.stderr.write(`${error.message}\nSee .env.example.\n`);
      process.exit(1);
    }
    throw error;
  }
}

const env = readEnv();

const database = createDatabase({
  connectionString: env.DATABASE_URL,
  applicationName: "atlas-api",
  onPoolError: (error) => {
    app.log.error({ err: error }, "postgres pool error");
  },
});

// LangSmith (ADR-014): LangGraph reads these variables itself. Unless Atlas's flag enables it,
// force tracing off so no workflow data leaves the machine by accident (e.g. a stray legacy
// LANGCHAIN_TRACING_V2 in the shell).
if (!env.LANGSMITH_TRACING) {
  process.env["LANGSMITH_TRACING"] = "false";
  process.env["LANGCHAIN_TRACING_V2"] = "false";
}

// Tracing and metrics (ADR-014). Spans are stored in PostgreSQL for the office's trace view and,
// only when an OTLP endpoint is configured, exported to a collector.
const telemetry = initTelemetry({
  serviceName: env.OTEL_SERVICE_NAME,
  otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null,
  spanSink: withoutRoutineReads({ write: (records) => insertSpans(database.db, records) }),
});

const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  // Fail fast instead of queueing commands while disconnected, so readiness reflects reality.
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectionName: "atlas-api",
});
redis.on("error", (error) => {
  app.log.warn({ err: error }, "redis connection error");
});

// Register every agent definition and its deployed version (AGENTS.md §11). The registry is
// validated against the shared agent contract at construction and fails fast if invalid.
const codingRuntime = tracedCodingRuntime(createCodingRuntime(env.CODING_RUNTIME));
const registry = createAgentRegistry({
  provider: env.AI_PROVIDER,
  model: env.PM_MODEL,
  overrides: {
    [DEVELOPER_KEY]: { provider: codingRuntime.name, model: env.DEVELOPER_MODEL },
    [QA_KEY]: { provider: env.AI_PROVIDER, model: env.QA_MODEL },
  },
});
const agentIds = await registerAgents(database.db, registry);
const projectManagerAgentId = agentIds.get("project-manager");
if (!projectManagerAgentId) throw new Error("project-manager agent is not registered");
const developerAgentId = agentIds.get(DEVELOPER_KEY);
if (!developerAgentId) throw new Error("full-stack-developer agent is not registered");
const qaAgentId = agentIds.get(QA_KEY);
if (!qaAgentId) throw new Error("qa-engineer agent is not registered");

// Agent runs cannot survive a restart: mark any left active as interrupted, unless another live
// instance owns them (ADR-014). Their workflows are resumed from the last checkpoint by
// `engine.recover()` below, which retries the step (ADR-007).
const interrupted = await failInterruptedRuns(database.db, await liveInstanceIds(database.db));

const checkpointer = await createCheckpointer(env.DATABASE_URL);
const storage = new LocalFileStorage({ rootDir: path.resolve(REPO_ROOT, env.STORAGE_ROOT) });
const documents = new DocumentStore(database.db, storage);
const tasks = new TaskService(database.db, documents, registry);
// Website templates (ADR-015). A broken catalog fails startup rather than planning without one.
const templateSource = {
  catalog: await TemplateCatalog.load(
    env.TEMPLATES_DIR ? path.resolve(REPO_ROOT, env.TEMPLATES_DIR) : DEFAULT_TEMPLATES_DIR,
  ),
  environment: LOCAL_WORKSPACE_ENVIRONMENT,
};
const engine = new WorkflowEngine({
  db: database.db,
  documents,
  tasks,
  checkpointer: checkpointer.saver,
  provider: tracedProvider(createModelProvider(env.AI_PROVIDER)),
  agentId: projectManagerAgentId,
  templates: templateSource,
  config: {
    model: env.PM_MODEL,
    effort: env.PM_EFFORT,
    maxOutputTokens: env.PM_MAX_OUTPUT_TOKENS,
    runTimeoutMs: env.DEFAULT_TASK_TIMEOUT_SECONDS * 1000,
    projectBudgetUsd: env.DEFAULT_PROJECT_BUDGET_USD,
  },
  logger: {
    info: (obj, msg) => {
      app.log.info(obj, msg);
    },
    warn: (obj, msg) => {
      app.log.warn(obj, msg);
    },
    error: (obj, msg) => {
      app.log.error(obj, msg);
    },
  },
});

// Workspace broker (Phase 5, ADR-009). Docker is only needed when a workspace is used; the API
// starts without it and reports provisioning failures per request.
const workspaceProvider = new LocalDockerWorkspaceProvider({
  workspaceRoot: path.resolve(REPO_ROOT, env.WORKSPACE_ROOT),
  ...(env.WORKSPACE_IMAGE ? { image: env.WORKSPACE_IMAGE } : {}),
});
const workspaces = new WorkspaceService(
  database.db,
  workspaceProvider,
  {
    image: workspaceProvider.image,
    limits: {
      cpus: env.WORKSPACE_CPUS,
      memoryMb: env.WORKSPACE_MEMORY_MB,
      pidsLimit: env.WORKSPACE_PIDS_LIMIT,
      tmpfsMb: env.WORKSPACE_TMPFS_MB,
      diskLimitMb: env.WORKSPACE_DISK_LIMIT_MB,
      maxCommandSeconds: env.WORKSPACE_COMMAND_TIMEOUT_SECONDS,
      maxOutputBytes: env.WORKSPACE_MAX_OUTPUT_BYTES,
    },
  },
  {
    info: (obj, msg) => {
      app.log.info(obj, msg);
    },
    warn: (obj, msg) => {
      app.log.warn(obj, msg);
    },
    error: (obj, msg) => {
      app.log.error(obj, msg);
    },
  },
);
const previews =
  env.LOCAL_PREVIEW_PORT === undefined
    ? null
    : new LocalPreviewServer({
        rootDir: path.resolve(REPO_ROOT, env.STORAGE_ROOT, "previews"),
        port: env.LOCAL_PREVIEW_PORT,
      });
const factory = new WebsiteFactory({
  db: database.db,
  documents,
  storage,
  workspaces,
  templates: templateSource,
  ...(previews ? { preview: previews } : {}),
  logger: {
    info: (obj, msg) => {
      app.log.info(obj, msg);
    },
    warn: (obj, msg) => {
      app.log.warn(obj, msg);
    },
    error: (obj, msg) => {
      app.log.error(obj, msg);
    },
  },
});
const developer = new DeveloperExecutionService({
  db: database.db,
  documents,
  tasks,
  registry,
  workspaces,
  runtime: codingRuntime,
  agentId: developerAgentId,
  factory,
  config: {
    model: env.DEVELOPER_MODEL,
    effort: env.DEVELOPER_EFFORT,
    runTimeoutMs: env.DEFAULT_TASK_TIMEOUT_SECONDS * 1000,
    projectBudgetUsd: env.DEFAULT_PROJECT_BUDGET_USD,
  },
  logger: {
    info: (obj, msg) => {
      app.log.info(obj, msg);
    },
    warn: (obj, msg) => {
      app.log.warn(obj, msg);
    },
    error: (obj, msg) => {
      app.log.error(obj, msg);
    },
  },
});

// Independent QA and the defect feedback loop (Phase 6, ADR-010).
const qa = new QaService({
  db: database.db,
  documents,
  storage,
  tasks,
  registry,
  workspaces,
  developer,
  browser: new DockerBrowserRunner(env.QA_BROWSER_IMAGE ? { image: env.QA_BROWSER_IMAGE } : {}),
  provider: tracedProvider(createQaModelProvider(env.AI_PROVIDER)),
  agentId: qaAgentId,
  factory,
  config: {
    model: env.QA_MODEL,
    effort: env.QA_EFFORT,
    maxOutputTokens: env.QA_MAX_OUTPUT_TOKENS,
    projectBudgetUsd: env.DEFAULT_PROJECT_BUDGET_USD,
    runTimeoutMs: env.QA_RUN_TIMEOUT_SECONDS * 1000,
    stepTimeoutMs: env.QA_STEP_TIMEOUT_MS,
    caseTimeoutMs: env.QA_CASE_TIMEOUT_MS,
    maxQaRuns: env.QA_MAX_RUNS_PER_LOOP,
    maxFixAttempts: env.QA_MAX_FIX_ATTEMPTS,
    scratchRoot: path.resolve(REPO_ROOT, env.STORAGE_ROOT, "tmp", "qa"),
  },
  logger: {
    info: (obj, msg) => {
      app.log.info(obj, msg);
    },
    warn: (obj, msg) => {
      app.log.warn(obj, msg);
    },
    error: (obj, msg) => {
      app.log.error(obj, msg);
    },
  },
});

// Stuck-run detection (ADR-014): orphaned runs are failed, stalled runs are reported.
const runMonitor = new RunMonitor({
  db: database.db,
  intervalMs: env.RUN_MONITOR_INTERVAL_MS,
  stallAfterMs: env.STALLED_RUN_MINUTES * 60_000,
  spanRetentionMs: env.SPAN_RETENTION_DAYS * 86_400_000,
  logger: {
    info: (obj, msg) => {
      app.log.info(obj, msg);
    },
    warn: (obj, msg) => {
      app.log.warn(obj, msg);
    },
    error: (obj, msg) => {
      app.log.error(obj, msg);
    },
  },
});

const app = await buildApp(
  {
    projects: createProjectRepository(database.db),
    workflows: { engine, queries: new WorkflowQueries(database.db, documents) },
    tasks: { service: tasks, registry, agentIds },
    execution: { workspaces, developer, qa },
    factory,
    monitoring: {
      db: database.db,
      defaultBudgetUsd: env.DEFAULT_PROJECT_BUDGET_USD,
      runHealth: () =>
        runMonitor.findings().map((f) => ({
          ...f,
          lastActivityAt: f.lastActivityAt?.toISOString() ?? null,
        })),
      telemetry: {
        otlpExport: env.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined,
        langsmith: env.LANGSMITH_TRACING,
        spanRetentionDays: env.SPAN_RETENTION_DAYS,
      },
    },
    auth: {
      mode: "token",
      accessToken: env.ATLAS_ACCESS_TOKEN,
      sessionTtlMs: env.SESSION_TTL_HOURS * 3_600_000,
      allowedOrigins: env.OFFICE_ORIGIN,
      // Local-first over http://localhost; set true behind HTTPS.
      secureCookies: env.OFFICE_ORIGIN.every((origin) => origin.startsWith("https://")),
    },
    realtime: {
      source: {
        maxSequences: () => maxEventSequences(database.db),
        eventsAfter: (stream, after, limit) =>
          listStreamEventsAfter(database.db, stream, after, limit),
      },
    },
    readinessChecks: {
      postgres: () => database.ping(),
      redis: async () => {
        await redis.ping();
      },
    },
  },
  {
    logger: createLoggerOptions({
      level: env.LOG_LEVEL,
      pretty: env.NODE_ENV === "development" && process.stdout.isTTY,
    }),
  },
);

// Component heartbeats (ADR-014): every component of this process reports its state, so
// failures and a dead process (stale heartbeats) are visible in the office.
const heartbeats = new HeartbeatRegistry(
  { write: (rows) => upsertHeartbeats(database.db, rows) },
  INSTANCE_ID,
  env.HEARTBEAT_INTERVAL_MS,
  (message) => {
    app.log.warn(message);
  },
);
heartbeats.register(COMPONENTS.api, () => ({ status: "ok", details: { port: env.APP_PORT } }));
heartbeats.register(COMPONENTS.workflowEngine, () => ({
  status: "ok",
  details: { activeSegments: engine.activeExecutions() },
}));
heartbeats.register(COMPONENTS.developer, () => ({
  status: "ok",
  details: { activeRuns: developer.activeRuns() },
}));
heartbeats.register(COMPONENTS.qa, () => ({
  status: "ok",
  details: { activeRuns: qa.activeRuns() },
}));
heartbeats.register(COMPONENTS.monitor, () => runMonitor.probe());
heartbeats.register(COMPONENTS.factory, () => ({
  status: "ok",
  details: {
    activeBuilds: factory.activeBuilds(),
    templates: templateSource.catalog.selectable(templateSource.environment).length,
    localPreviews: previews !== null,
  },
}));
const publisher = app.realtime?.publisher;
if (publisher) heartbeats.register(COMPONENTS.realtime, () => publisher.health());

if (env.LANGSMITH_TRACING) {
  app.log.warn(
    { project: env.LANGSMITH_PROJECT ?? "default" },
    "LANGSMITH_TRACING=true: workflow inputs and outputs are sent to LangSmith",
  );
}
if (env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  app.log.info({ endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT }, "exporting telemetry over OTLP");
}

if (interrupted.length > 0) {
  app.log.warn(
    { runIds: interrupted },
    "marked runs interrupted by the previous shutdown as failed",
  );
}
app.log.info(
  { provider: env.AI_PROVIDER, model: env.PM_MODEL, effort: env.PM_EFFORT },
  "project manager configured",
);
app.log.info(
  { runtime: codingRuntime.name, model: env.DEVELOPER_MODEL, image: workspaceProvider.image },
  "developer configured",
);
if (env.CODING_RUNTIME === "fake") {
  app.log.warn("CODING_RUNTIME=fake: developer runs use a scripted sample; no model is called");
}
if (env.AI_PROVIDER === "fake") {
  app.log.warn("AI_PROVIDER=fake: runs return labelled sample outputs; no model is called");
}

// Redis being down at boot is reported by /ready rather than preventing startup.
redis.connect().catch((error: unknown) => {
  app.log.warn({ err: error }, "redis not reachable at startup");
});

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "shutting down");

  const forceExit = setTimeout(() => {
    app.log.error("graceful shutdown timed out; exiting");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  try {
    await runMonitor.stop();
    await app.close();
    await factory.shutdown();
    await previews?.close();
    // QA and developer runs record themselves as interrupted; developer tasks are blocked.
    await qa.shutdown();
    await developer.shutdown();
    // Abort in-flight runs; they record themselves as interrupted before the pool closes.
    // Abort in-flight steps (workflows stay `running` and are recovered on the next start).
    await engine.shutdown();
    await checkpointer.close();
    // Record a clean stop (not a failure) and flush spans before the pool closes.
    await heartbeats.stop();
    await telemetry.shutdown().catch(() => undefined);
    await Promise.allSettled([database.close(), redis.quit()]);
  } finally {
    clearTimeout(forceExit);
  }
}

process.once("SIGINT", (signal) => void shutdown(signal));
process.once("SIGTERM", (signal) => void shutdown(signal));

try {
  await app.listen({ host: env.APP_HOST, port: env.APP_PORT });
} catch (error) {
  app.log.fatal({ err: error }, "failed to start API");
  await qa.shutdown();
  await developer.shutdown();
  await engine.shutdown();
  await telemetry.shutdown().catch(() => undefined);
  await Promise.allSettled([checkpointer.close(), database.close(), redis.quit()]);
  process.exit(1);
}

heartbeats.start();
runMonitor.start();
if (previews) {
  try {
    await previews.start();
    app.log.info({ port: env.LOCAL_PREVIEW_PORT }, "local previews at http://p-<token>.localhost");
  } catch (error) {
    app.log.warn({ err: error }, "local preview server did not start; previews are off");
  }
}

// Resume workflows that were mid-step when the previous process stopped.
const recovered = await engine.recover();
if (recovered.length > 0) {
  app.log.warn(
    { workflowRunIds: recovered },
    "resuming workflows interrupted by the previous shutdown",
  );
}

// Developer tasks left in progress by the previous process are blocked for an explicit retry, and
// workspaces whose containers disappeared are marked stopped (recreated on next use).
const blockedTasks = await developer.recover();
if (blockedTasks.length > 0) {
  app.log.warn(
    { taskIds: blockedTasks },
    "blocked developer tasks interrupted by the previous shutdown",
  );
}
// Deliveries left building by the previous process are failed (they are cheap to rebuild).
const failedDeliveries = await factory.recover(await liveInstanceIds(database.db));
if (failedDeliveries.length > 0) {
  app.log.warn({ deliveryIds: failedDeliveries }, "failed deliveries interrupted by a restart");
}
// Active QA loops resume where it is safe, or escalate explicitly.
const loops = await qa.recover();
if (loops.length > 0) app.log.warn({ qaLoopIds: loops }, "advancing QA loops after restart");
try {
  const stopped = await workspaces.reconcile();
  if (stopped.length > 0)
    app.log.warn({ workspaceIds: stopped }, "workspaces without a running container");
  // Containers of workspaces already recorded as destroyed are removed (audited); unknown ones
  // are only reported (Phase 11).
  const orphans = await workspaces.cleanupOrphans();
  if (orphans.removed.length > 0)
    app.log.warn({ workspaceIds: orphans.removed }, "removed containers of destroyed workspaces");
  if (orphans.unknown.length > 0)
    app.log.warn(
      { workspaceIds: orphans.unknown },
      "Atlas workspace containers with no record in this database were left alone",
    );
} catch (error) {
  app.log.warn({ err: error }, "workspace reconciliation skipped (is Docker running?)");
}
