import { executionEnvProblems, executionEnvShape, unsetIfEmpty } from "@atlas/orchestrator";
import { z } from "zod";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

/**
 * Environment variables the API needs. Validated once at startup; the process exits on failure.
 * Variables for later phases (model providers, LangSmith, limits) are validated when introduced.
 */
export const apiEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    /** Loopback by default: Atlas is local-first and must not be exposed on the LAN unintentionally. */
    APP_HOST: z.string().min(1).default("127.0.0.1"),
    APP_PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),

    /**
     * Owner access token (ADR-011): exchanged for a session cookie by the office, or sent as a
     * bearer token by scripts. Required; generate one with `openssl rand -base64 36`.
     */
    ATLAS_ACCESS_TOKEN: z.string().min(32),
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),
    /** Origins of the office allowed to use session cookies for writes (comma-separated). */
    OFFICE_ORIGIN: z
      .string()
      .default("http://localhost:5173,http://127.0.0.1:5173")
      .transform((value) =>
        value
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.url({ protocol: /^https?$/ })).min(1)),
    // Execution settings shared with workers (ADR-017): database, Redis, providers, storage,
    // workspaces, developer, QA, budgets, templates, heartbeats.
    ...executionEnvShape,
    PM_MODEL: z.string().min(1).default("claude-opus-5-5"),
    PM_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
    PM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1_024).max(128_000).default(32_000),
    /** Queue mode (ADR-017): how often the API advances QA loops whose runs finish in workers. */
    QA_LOOP_WATCH_INTERVAL_MS: z.coerce.number().int().min(1_000).max(60_000).default(3_000),

    /**
     * Port for local previews of delivered sites (`http://p-<token>.localhost:<port>/`, loopback
     * only). Unset: previews are off and deliveries carry run instructions only.
     */
    LOCAL_PREVIEW_PORT: z.preprocess(
      unsetIfEmpty,
      z.coerce.number().int().min(1_024).max(65_535).optional(),
    ),

    // Observability (Phase 9, ADR-014).
    /**
     * OTLP/HTTP collector base URL (e.g. http://127.0.0.1:4318). Unset: traces are kept only in
     * PostgreSQL and metrics are not exported; nothing leaves the machine.
     */
    OTEL_EXPORTER_OTLP_ENDPOINT: z.preprocess(
      unsetIfEmpty,
      z.url({ protocol: /^https?$/ }).optional(),
    ),
    OTEL_SERVICE_NAME: z.string().min(1).max(100).default("atlas-api"),
    /** Days to keep spans in `trace_spans` (0 keeps them). */
    SPAN_RETENTION_DAYS: z.coerce.number().int().min(0).max(365).default(7),
    RUN_MONITOR_INTERVAL_MS: z.coerce.number().int().min(5_000).max(600_000).default(30_000),
    /** A run with no status change or tool call for this long is reported as stalled. */
    STALLED_RUN_MINUTES: z.coerce.number().int().min(1).max(1_440).default(10),
    /**
     * LangSmith tracing of the LangGraph workflow. Off unless explicitly enabled: it sends
     * workflow inputs and outputs to LangSmith. The key is read by the LangSmith SDK itself.
     */
    LANGSMITH_TRACING: z.stringbool().default(false),
    LANGSMITH_API_KEY: z.preprocess(unsetIfEmpty, z.string().min(1).optional()),
    LANGSMITH_PROJECT: z.preprocess(unsetIfEmpty, z.string().min(1).max(200).optional()),
  })
  .refine((env) => !env.LANGSMITH_TRACING || env.LANGSMITH_API_KEY !== undefined, {
    path: ["LANGSMITH_API_KEY"],
    error: "required when LANGSMITH_TRACING is true",
  })
  .superRefine((env, ctx) => {
    for (const problem of executionEnvProblems(env)) {
      ctx.addIssue({ code: "custom", path: [problem.path], message: problem.message });
    }
  });

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export class EnvValidationError extends Error {
  override readonly name = "EnvValidationError";

  constructor(readonly problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

/**
 * Parse and validate the environment. Error messages name the offending variables but never
 * include their values, which may contain credentials.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): ApiEnv {
  const result = apiEnvSchema.safeParse(source);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) => {
    const variable = issue.path[0] === undefined ? "(root)" : String(issue.path[0]);
    const reason = issue.code === "invalid_type" ? "is required" : "is invalid";
    return `${variable} ${reason}`;
  });
  throw new EnvValidationError(problems);
}
