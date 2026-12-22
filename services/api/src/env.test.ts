import { describe, expect, it } from "vitest";

import { EnvValidationError, loadEnv } from "./env.js";

const valid = {
  DATABASE_URL: "postgresql://atlas:s3cret-pw@127.0.0.1:5442/atlas",
  REDIS_URL: "redis://127.0.0.1:6379",
  ATLAS_ACCESS_TOKEN: "x".repeat(32),
};

describe("loadEnv", () => {
  it("applies local-first defaults", () => {
    expect(loadEnv(valid)).toMatchObject({
      NODE_ENV: "development",
      APP_HOST: "127.0.0.1",
      APP_PORT: 3000,
      LOG_LEVEL: "info",
    });
  });

  it("defaults the coding runtime to the offline fake and validates workspace limits", () => {
    expect(loadEnv(valid)).toMatchObject({
      CODING_RUNTIME: "fake",
      WORKSPACE_ROOT: "./storage/workspaces",
      WORKSPACE_CPUS: 2,
      WORKSPACE_MEMORY_MB: 2_048,
      WORKSPACE_COMMAND_TIMEOUT_SECONDS: 300,
      QA_MAX_RUNS_PER_LOOP: 3,
      QA_MAX_FIX_ATTEMPTS: 2,
    });
    expect(() => loadEnv({ ...valid, QA_MAX_RUNS_PER_LOOP: "0" })).toThrow(
      /QA_MAX_RUNS_PER_LOOP is invalid/,
    );
    expect(() => loadEnv({ ...valid, CODING_RUNTIME: "shell" })).toThrow(
      /CODING_RUNTIME is invalid/,
    );
    expect(() => loadEnv({ ...valid, WORKSPACE_MEMORY_MB: "64" })).toThrow(
      /WORKSPACE_MEMORY_MB is invalid/,
    );
    expect(() => loadEnv({ ...valid, WORKSPACE_IMAGE: "bad image" })).toThrow(
      /WORKSPACE_IMAGE is invalid/,
    );
  });

  it("requires a long access token and parses the office origins", () => {
    expect(() => loadEnv({ ...valid, ATLAS_ACCESS_TOKEN: "short" })).toThrow(
      /ATLAS_ACCESS_TOKEN is invalid/,
    );
    const { ATLAS_ACCESS_TOKEN: _omit, ...withoutToken } = valid;
    expect(() => loadEnv(withoutToken)).toThrow(/ATLAS_ACCESS_TOKEN is required/);
    expect(loadEnv(valid).OFFICE_ORIGIN).toEqual([
      "http://localhost:5173",
      "http://127.0.0.1:5173",
    ]);
    expect(() => loadEnv({ ...valid, OFFICE_ORIGIN: "javascript:alert(1)" })).toThrow(
      /OFFICE_ORIGIN is invalid/,
    );
  });

  it("keeps telemetry local unless configured, and LangSmith off unless explicitly enabled", () => {
    expect(loadEnv({ ...valid, LANGSMITH_API_KEY: "", LANGSMITH_TRACING: "false" })).toMatchObject({
      LANGSMITH_TRACING: false,
      SPAN_RETENTION_DAYS: 7,
      HEARTBEAT_INTERVAL_MS: 10_000,
      STALLED_RUN_MINUTES: 10,
    });
    expect(loadEnv(valid).OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(loadEnv(valid).LANGSMITH_API_KEY).toBeUndefined();
    expect(() => loadEnv({ ...valid, LANGSMITH_TRACING: "true" })).toThrow(
      /LANGSMITH_API_KEY is invalid/,
    );
    expect(
      loadEnv({ ...valid, LANGSMITH_TRACING: "true", LANGSMITH_API_KEY: "lsv2-key" })
        .LANGSMITH_TRACING,
    ).toBe(true);
    expect(() => loadEnv({ ...valid, OTEL_EXPORTER_OTLP_ENDPOINT: "grpc://collector" })).toThrow(
      /OTEL_EXPORTER_OTLP_ENDPOINT is invalid/,
    );
  });

  it("coerces APP_PORT from a string", () => {
    expect(loadEnv({ ...valid, APP_PORT: "4000" }).APP_PORT).toBe(4000);
  });

  it("names missing variables", () => {
    expect(() => loadEnv({})).toThrow(EnvValidationError);
    expect(() => loadEnv({})).toThrow(/DATABASE_URL is required/);
    expect(() => loadEnv({})).toThrow(/REDIS_URL is required/);
  });

  it("rejects wrong URL schemes and out-of-range ports", () => {
    expect(() => loadEnv({ ...valid, DATABASE_URL: "mysql://x@localhost/db" })).toThrow(
      /DATABASE_URL is invalid/,
    );
    expect(() => loadEnv({ ...valid, APP_PORT: "70000" })).toThrow(/APP_PORT is invalid/);
  });

  it("never includes variable values in the error message", () => {
    try {
      loadEnv({ ...valid, REDIS_URL: "http://user:s3cret-pw@host" });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain("s3cret-pw");
    }
  });
});
