import { hostname } from "node:os";

import { EXECUTION_JOB_KINDS, executionJobKindSchema } from "@atlas/contracts";
import { executionEnvProblems, executionEnvShape, unsetIfEmpty } from "@atlas/orchestrator";
import { z } from "zod";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

/** Worker settings (ADR-017): the shared execution settings plus the worker's own. */
export const workerEnvSchema = z
  .object({
    ...executionEnvShape,
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
    /** Shown in the office; defaults to the host name. */
    WORKER_NAME: z.string().min(1).max(100).default(hostname()),
    /** Job kinds this worker runs (comma-separated); all by default. */
    WORKER_CAPABILITIES: z
      .string()
      .default(EXECUTION_JOB_KINDS.join(","))
      .transform((value) =>
        value
          .split(",")
          .map((kind) => kind.trim())
          .filter(Boolean),
      )
      .pipe(z.array(executionJobKindSchema).min(1)),
    /** Jobs of each kind executed at once. */
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
    /** Deployed version, reported in the registry (set by the image build). */
    ATLAS_VERSION: z.string().min(1).max(100).default("dev"),
    /**
     * Serve this worker's workspaces to remote clients (the API in the cloud) on this port.
     * Requires WORKSPACE_HOST_SECRET. Unset: no workspace host.
     */
    WORKSPACE_HOST_PORT: z.preprocess(
      unsetIfEmpty,
      z.coerce.number().int().min(1_024).max(65_535).optional(),
    ),
    /** Interface the workspace host listens on; loopback unless deployed on a private network. */
    WORKSPACE_HOST_BIND: z.string().min(1).default("127.0.0.1"),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.preprocess(
      unsetIfEmpty,
      z.url({ protocol: /^https?$/ }).optional(),
    ),
    OTEL_SERVICE_NAME: z.string().min(1).max(100).default("atlas-worker"),
  })
  .superRefine((env, ctx) => {
    for (const problem of executionEnvProblems(env)) {
      ctx.addIssue({ code: "custom", path: [problem.path], message: problem.message });
    }
    if (env.WORKSPACE_PROVIDER !== "local") {
      ctx.addIssue({
        code: "custom",
        path: ["WORKSPACE_PROVIDER"],
        message: "workers run workspaces themselves and must use the local provider",
      });
    }
    if (env.WORKSPACE_HOST_PORT !== undefined && !env.WORKSPACE_HOST_SECRET) {
      ctx.addIssue({
        code: "custom",
        path: ["WORKSPACE_HOST_SECRET"],
        message: "required when WORKSPACE_HOST_PORT is set",
      });
    }
  });

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

/** Variable names of every problem; values are never included (they may hold credentials). */
export function loadWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const result = workerEnvSchema.safeParse(source);
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) => `${issue.path[0] === undefined ? "(root)" : String(issue.path[0])} is invalid`,
  );
  throw new Error(`Invalid environment configuration:\n  - ${problems.join("\n  - ")}`);
}
