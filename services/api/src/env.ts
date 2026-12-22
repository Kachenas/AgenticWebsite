import { z } from "zod";

/** Empty values (e.g. `LANGSMITH_API_KEY=` copied from .env.example) mean "not set". */
const unsetIfEmpty = (value: unknown) => (value === "" ? undefined : value);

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
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),

    /**
     * Model provider. `fake` returns labelled sample outputs without network calls (offline UI
     * work and tests). Anthropic credentials are resolved by the SDK itself (ANTHROPIC_API_KEY
     * or an `ant auth login` profile) and are deliberately not read or logged here.
     */
    AI_PROVIDER: z.enum(["anthropic", "fake"]).default("anthropic"),
    PM_MODEL: z.string().min(1).default("claude-opus-5-5"),
    PM_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
    PM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1_024).max(128_000).default(32_000),

    /** Root for documents and artifacts; relative paths resolve from the repository root. */
    STORAGE_ROOT: z.string().min(1).default("./storage"),
    DEFAULT_TASK_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(7_200).default(1_800),

    /**
     * Coding runtime for the Full-stack Developer (ADR-009). `fake` drives the real, authorized
     * workspace tools from a script and calls no model; `claude-agent-sdk` is an explicit opt-in
     * because it runs a paid, autonomous agent loop.
     */
    CODING_RUNTIME: z.enum(["claude-agent-sdk", "fake"]).default("fake"),
    DEVELOPER_MODEL: z.string().min(1).default("claude-opus-5-5"),
    DEVELOPER_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),

    /** Workspace broker (ADR-009). Relative paths resolve from the repository root. */
    WORKSPACE_ROOT: z.string().min(1).default("./storage/workspaces"),
    /** Defaults to a tag derived from the bundled Dockerfile, built on first use. */
    WORKSPACE_IMAGE: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+$/)
      .optional(),
    WORKSPACE_CPUS: z.coerce.number().positive().max(16).default(2),
    WORKSPACE_MEMORY_MB: z.coerce.number().int().min(256).max(65_536).default(2_048),
    WORKSPACE_PIDS_LIMIT: z.coerce.number().int().min(32).max(4_096).default(256),
    WORKSPACE_TMPFS_MB: z.coerce.number().int().min(16).max(8_192).default(256),
    WORKSPACE_DISK_LIMIT_MB: z.coerce.number().int().min(64).max(102_400).default(2_048),
    WORKSPACE_COMMAND_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(7_200).default(300),
    WORKSPACE_MAX_OUTPUT_BYTES: z.coerce.number().int().min(1_024).max(4_194_304).default(65_536),

    /** QA agent and isolated browser (ADR-010). The QA agent writes plans with AI_PROVIDER. */
    QA_MODEL: z.string().min(1).default("claude-opus-5-5"),
    QA_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
    QA_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1_024).max(64_000).default(16_000),
    QA_BROWSER_IMAGE: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+$/)
      .optional(),
    QA_RUN_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(7_200).default(900),
    QA_STEP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),
    QA_CASE_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(600_000).default(60_000),
    /** Feedback-loop limits: QA runs per loop and fix attempts per defect before escalation. */
    QA_MAX_RUNS_PER_LOOP: z.coerce.number().int().min(1).max(20).default(3),
    QA_MAX_FIX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(2),
    DEFAULT_PROJECT_BUDGET_USD: z.coerce.number().positive().max(10_000).default(20),

    // Website factory (Phase 10, ADR-015).
    /** Template catalog; defaults to `templates/` in the repository. */
    TEMPLATES_DIR: z.preprocess(unsetIfEmpty, z.string().min(1).optional()),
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
    HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(10_000),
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
