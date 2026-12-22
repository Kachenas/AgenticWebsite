import { readFileSync } from "node:fs";
import path from "node:path";

import { tracedCodingRuntime, tracedProvider } from "@atlas/agent-runtime";
import { createCodingRuntime, createQaModelProvider } from "@atlas/agents";
import { LocalFileStorage, S3ObjectStorage, type ObjectStorage } from "@atlas/storage";
import {
  DEFAULT_TEMPLATES_DIR,
  LOCAL_WORKSPACE_ENVIRONMENT,
  TemplateCatalog,
} from "@atlas/templates";
import {
  DockerBrowserRunner,
  LocalDockerWorkspaceProvider,
  RemoteWorkspaceProvider,
  type WorkspaceProvider,
} from "@atlas/workspace";
import { z } from "zod";

import type { DeveloperConfig } from "./developer/service.js";
import type { TemplateSource } from "./factory/source.js";
import type { QaConfig } from "./qa/service.js";
import type { WorkspaceServiceConfig } from "./workspaces/service.js";

/**
 * Execution settings shared by the API and workers (ADR-017), so both validate them the same way
 * and with the same defaults. Each service adds its own settings to this shape.
 */

/** Empty values (e.g. `S3_PREFIX=` copied from .env.example) mean "not set". */
export const unsetIfEmpty = (value: unknown) => (value === "" ? undefined : value);
const imageRef = z.string().regex(/^[a-z0-9][a-z0-9._/@:-]*$/);
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const executionEnvShape = {
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  /**
   * Model provider. `fake` returns labelled sample outputs without network calls. Anthropic
   * credentials are resolved by the SDK itself and are never read or logged here.
   */
  AI_PROVIDER: z.enum(["anthropic", "fake"]).default("anthropic"),

  /**
   * `inline` (default): agent work runs in the API process. `queue`: the API queues it and
   * workers (`services/worker`) execute it (ADR-017).
   */
  EXECUTION_MODE: z.enum(["inline", "queue"]).default("inline"),

  /** Documents and artifacts: the local filesystem (default) or S3 (ADR-017). */
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  /** Local storage root; relative paths resolve from the repository root. */
  STORAGE_ROOT: z.string().min(1).default("./storage"),
  S3_BUCKET: z.preprocess(unsetIfEmpty, z.string().min(3).max(63).optional()),
  S3_REGION: z.preprocess(unsetIfEmpty, z.string().min(1).optional()),
  S3_PREFIX: z.preprocess(unsetIfEmpty, z.string().min(1).optional()),
  /** S3-compatible endpoint (tests and local development only). */
  S3_ENDPOINT: z.preprocess(unsetIfEmpty, z.url().optional()),
  S3_KMS_KEY_ID: z.preprocess(unsetIfEmpty, z.string().min(1).optional()),

  DEFAULT_TASK_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(7_200).default(1_800),
  DEFAULT_PROJECT_BUDGET_USD: z.coerce.number().positive().max(10_000).default(20),

  /**
   * Coding runtime for the Full-stack Developer (ADR-009). `fake` drives the real, authorized
   * workspace tools from a script and calls no model; `claude-agent-sdk` is an explicit opt-in.
   */
  CODING_RUNTIME: z.enum(["claude-agent-sdk", "fake"]).default("fake"),
  DEVELOPER_MODEL: z.string().min(1).default("claude-opus-5-5"),
  DEVELOPER_EFFORT: effort.default("high"),

  /**
   * Workspaces: Docker on this machine (`local`), or a workspace host reached over HTTPS
   * (`remote`, ADR-017) for processes that cannot run containers.
   */
  WORKSPACE_PROVIDER: z.enum(["local", "remote"]).default("local"),
  WORKSPACE_HOST_URL: z.preprocess(unsetIfEmpty, z.url({ protocol: /^https?$/ }).optional()),
  /** Shared secret for signing workspace-host requests (32+ characters). */
  WORKSPACE_HOST_SECRET: z.preprocess(unsetIfEmpty, z.string().min(32).optional()),
  /** Workspace broker (ADR-009). Relative paths resolve from the repository root. */
  WORKSPACE_ROOT: z.string().min(1).default("./storage/workspaces"),
  /** Defaults to a tag derived from the bundled Dockerfile, built on first use. */
  WORKSPACE_IMAGE: z.preprocess(unsetIfEmpty, imageRef.optional()),
  WORKSPACE_CPUS: z.coerce.number().positive().max(16).default(2),
  WORKSPACE_MEMORY_MB: z.coerce.number().int().min(256).max(65_536).default(2_048),
  WORKSPACE_PIDS_LIMIT: z.coerce.number().int().min(32).max(4_096).default(256),
  WORKSPACE_TMPFS_MB: z.coerce.number().int().min(16).max(8_192).default(256),
  WORKSPACE_DISK_LIMIT_MB: z.coerce.number().int().min(64).max(102_400).default(2_048),
  WORKSPACE_COMMAND_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(7_200).default(300),
  WORKSPACE_MAX_OUTPUT_BYTES: z.coerce.number().int().min(1_024).max(4_194_304).default(65_536),

  /** QA agent and isolated browser (ADR-010). The QA agent writes plans with AI_PROVIDER. */
  QA_MODEL: z.string().min(1).default("claude-opus-5-5"),
  QA_EFFORT: effort.default("medium"),
  QA_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1_024).max(64_000).default(16_000),
  QA_BROWSER_IMAGE: z.preprocess(unsetIfEmpty, imageRef.optional()),
  QA_RUN_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(7_200).default(900),
  QA_STEP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),
  QA_CASE_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(600_000).default(60_000),
  /** Feedback-loop limits: QA runs per loop and fix attempts per defect before escalation. */
  QA_MAX_RUNS_PER_LOOP: z.coerce.number().int().min(1).max(20).default(3),
  QA_MAX_FIX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(2),

  // Website factory (Phase 10, ADR-015).
  /** Template catalog; defaults to `templates/` in the repository. */
  TEMPLATES_DIR: z.preprocess(unsetIfEmpty, z.string().min(1).optional()),

  HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(10_000),
} as const;

export const executionEnvSchema = z.object(executionEnvShape);
export type ExecutionEnv = z.infer<typeof executionEnvSchema>;

/** Cross-field rules for the shared settings; services call it from their schema's refine. */
export function executionEnvProblems(env: ExecutionEnv): { path: string; message: string }[] {
  const problems: { path: string; message: string }[] = [];
  if (env.STORAGE_DRIVER === "s3") {
    if (!env.S3_BUCKET) problems.push({ path: "S3_BUCKET", message: "required for S3 storage" });
    if (!env.S3_REGION) problems.push({ path: "S3_REGION", message: "required for S3 storage" });
  }
  if (env.WORKSPACE_PROVIDER === "remote") {
    if (!env.WORKSPACE_HOST_URL)
      problems.push({ path: "WORKSPACE_HOST_URL", message: "required for remote workspaces" });
    if (!env.WORKSPACE_HOST_SECRET)
      problems.push({ path: "WORKSPACE_HOST_SECRET", message: "required for remote workspaces" });
  }
  return problems;
}

/**
 * Secrets may be given as files (`NAME_FILE=/run/secrets/name`), as Docker and ECS mount them,
 * instead of environment values. The file wins only when `NAME` is unset. Values are never
 * logged; a missing file is an error naming the variable only.
 */
export const SECRET_VARIABLES = [
  "ATLAS_ACCESS_TOKEN",
  "DATABASE_URL",
  "DATABASE_PASSWORD",
  "REDIS_URL",
  "REDIS_PASSWORD",
  "WORKSPACE_HOST_SECRET",
  "ANTHROPIC_API_KEY",
  "LANGSMITH_API_KEY",
] as const;

export function applySecretFiles(target: NodeJS.ProcessEnv = process.env): void {
  for (const name of SECRET_VARIABLES) {
    const file = target[`${name}_FILE`];
    if (!file || (target[name] !== undefined && target[name] !== "")) continue;
    try {
      target[name] = readFileSync(file, "utf8").trim();
    } catch {
      throw new Error(`${name}_FILE could not be read`);
    }
  }
}

/**
 * Managed databases keep the password in its own secret (RDS and ElastiCache in AWS): when
 * `DATABASE_PASSWORD` or `REDIS_PASSWORD` is set, it is placed into the matching URL, so the
 * URL itself carries no credential. Then the password variables are removed from the process.
 */
export function applyServicePasswords(target: NodeJS.ProcessEnv = process.env): void {
  for (const [urlName, passwordName] of [
    ["DATABASE_URL", "DATABASE_PASSWORD"],
    ["REDIS_URL", "REDIS_PASSWORD"],
  ] as const) {
    const password = target[passwordName];
    const url = target[urlName];
    if (!password || !url) continue;
    try {
      const parsed = new URL(url);
      parsed.password = password;
      target[urlName] = parsed.toString();
    } catch {
      throw new Error(`${urlName} is invalid`);
    }
    Reflect.deleteProperty(target, passwordName);
  }
}

export interface ExecutionRuntime {
  storage: ObjectStorage;
  workspaceProvider: WorkspaceProvider;
  browser: DockerBrowserRunner;
  templates: TemplateSource;
  codingRuntime: ReturnType<typeof tracedCodingRuntime>;
  qaProvider: ReturnType<typeof tracedProvider>;
  workspace: WorkspaceServiceConfig;
  developer: DeveloperConfig;
  qa: QaConfig;
}

/** Build storage, workspaces, templates, and agent runtimes from validated settings. */
export async function createExecutionRuntime(
  env: ExecutionEnv,
  repoRoot: string,
): Promise<ExecutionRuntime> {
  const resolve = (p: string) => path.resolve(repoRoot, p);
  const storage: ObjectStorage =
    env.STORAGE_DRIVER === "s3"
      ? new S3ObjectStorage({
          bucket: env.S3_BUCKET ?? "",
          region: env.S3_REGION ?? "",
          ...(env.S3_PREFIX ? { prefix: env.S3_PREFIX } : {}),
          ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
          ...(env.S3_KMS_KEY_ID ? { kmsKeyId: env.S3_KMS_KEY_ID } : {}),
        })
      : new LocalFileStorage({ rootDir: resolve(env.STORAGE_ROOT) });
  const local = new LocalDockerWorkspaceProvider({
    workspaceRoot: resolve(env.WORKSPACE_ROOT),
    ...(env.WORKSPACE_IMAGE ? { image: env.WORKSPACE_IMAGE } : {}),
  });
  const workspaceProvider: WorkspaceProvider =
    env.WORKSPACE_PROVIDER === "remote"
      ? new RemoteWorkspaceProvider({
          url: env.WORKSPACE_HOST_URL ?? "",
          secret: env.WORKSPACE_HOST_SECRET ?? "",
          name: local.name,
          containerRoot: local.containerRoot,
        })
      : local;
  const templates: TemplateSource = {
    catalog: await TemplateCatalog.load(
      env.TEMPLATES_DIR ? resolve(env.TEMPLATES_DIR) : DEFAULT_TEMPLATES_DIR,
    ),
    environment: LOCAL_WORKSPACE_ENVIRONMENT,
  };
  return {
    storage,
    workspaceProvider,
    browser: new DockerBrowserRunner(env.QA_BROWSER_IMAGE ? { image: env.QA_BROWSER_IMAGE } : {}),
    templates,
    codingRuntime: tracedCodingRuntime(createCodingRuntime(env.CODING_RUNTIME)),
    qaProvider: tracedProvider(createQaModelProvider(env.AI_PROVIDER)),
    workspace: {
      // The image the workspaces run; recorded on each workspace row.
      image: local.image,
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
    developer: {
      model: env.DEVELOPER_MODEL,
      effort: env.DEVELOPER_EFFORT,
      runTimeoutMs: env.DEFAULT_TASK_TIMEOUT_SECONDS * 1000,
      projectBudgetUsd: env.DEFAULT_PROJECT_BUDGET_USD,
    },
    qa: {
      model: env.QA_MODEL,
      effort: env.QA_EFFORT,
      maxOutputTokens: env.QA_MAX_OUTPUT_TOKENS,
      projectBudgetUsd: env.DEFAULT_PROJECT_BUDGET_USD,
      runTimeoutMs: env.QA_RUN_TIMEOUT_SECONDS * 1000,
      stepTimeoutMs: env.QA_STEP_TIMEOUT_MS,
      caseTimeoutMs: env.QA_CASE_TIMEOUT_MS,
      maxQaRuns: env.QA_MAX_RUNS_PER_LOOP,
      maxFixAttempts: env.QA_MAX_FIX_ATTEMPTS,
      scratchRoot: resolve(path.join(env.STORAGE_ROOT, "tmp", "qa")),
    },
  };
}
