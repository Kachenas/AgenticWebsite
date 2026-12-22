// API process entry point: wires real dependencies and handles graceful shutdown.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAgentRegistry } from "@atlas/agents";
import { createDatabase, createProjectRepository, failInterruptedRuns } from "@atlas/database";
import {
  DEVELOPER_KEY,
  DeveloperExecutionService,
  DocumentStore,
  TaskService,
  WorkflowEngine,
  WorkspaceService,
  createCheckpointer,
  registerAgents,
} from "@atlas/orchestrator";
import { LocalFileStorage } from "@atlas/storage";
import { LocalDockerWorkspaceProvider } from "@atlas/workspace";
import { Redis } from "ioredis";

import { buildApp, createLoggerOptions } from "./app.js";
import { EnvValidationError, loadEnv, type ApiEnv } from "./env.js";
import { createCodingRuntime, createModelProvider } from "./planning/providers.js";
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
const codingRuntime = createCodingRuntime(env.CODING_RUNTIME);
const registry = createAgentRegistry({
  provider: env.AI_PROVIDER,
  model: env.PM_MODEL,
  overrides: { [DEVELOPER_KEY]: { provider: codingRuntime.name, model: env.DEVELOPER_MODEL } },
});
const agentIds = await registerAgents(database.db, registry);
const projectManagerAgentId = agentIds.get("project-manager");
if (!projectManagerAgentId) throw new Error("project-manager agent is not registered");
const developerAgentId = agentIds.get(DEVELOPER_KEY);
if (!developerAgentId) throw new Error("full-stack-developer agent is not registered");

// Agent runs cannot survive a restart: mark any left active as interrupted. Their workflows are
// resumed from the last checkpoint by `engine.recover()` below, which retries the step (ADR-007).
const interrupted = await failInterruptedRuns(database.db);

const checkpointer = await createCheckpointer(env.DATABASE_URL);
const documents = new DocumentStore(
  database.db,
  new LocalFileStorage({ rootDir: path.resolve(REPO_ROOT, env.STORAGE_ROOT) }),
);
const tasks = new TaskService(database.db, documents, registry);
const engine = new WorkflowEngine({
  db: database.db,
  documents,
  tasks,
  checkpointer: checkpointer.saver,
  provider: createModelProvider(env.AI_PROVIDER),
  agentId: projectManagerAgentId,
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
const developer = new DeveloperExecutionService({
  db: database.db,
  documents,
  tasks,
  registry,
  workspaces,
  runtime: codingRuntime,
  agentId: developerAgentId,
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

const app = await buildApp(
  {
    projects: createProjectRepository(database.db),
    workflows: { engine, queries: new WorkflowQueries(database.db, documents) },
    tasks: { service: tasks, registry, agentIds },
    execution: { workspaces, developer },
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
    await app.close();
    // Developer runs record themselves as interrupted and block their tasks.
    await developer.shutdown();
    // Abort in-flight runs; they record themselves as interrupted before the pool closes.
    // Abort in-flight steps (workflows stay `running` and are recovered on the next start).
    await engine.shutdown();
    await checkpointer.close();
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
  await developer.shutdown();
  await engine.shutdown();
  await Promise.allSettled([checkpointer.close(), database.close(), redis.quit()]);
  process.exit(1);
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
try {
  const stopped = await workspaces.reconcile();
  if (stopped.length > 0)
    app.log.warn({ workspaceIds: stopped }, "workspaces without a running container");
} catch (error) {
  app.log.warn({ err: error }, "workspace reconciliation skipped (is Docker running?)");
}
