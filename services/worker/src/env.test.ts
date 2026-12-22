import { describe, expect, it } from "vitest";

import { loadWorkerEnv } from "./env.js";

const base = {
  DATABASE_URL: "postgresql://atlas:x@127.0.0.1:5442/atlas",
  REDIS_URL: "redis://127.0.0.1:6379",
};

describe("worker settings", () => {
  it("defaults to every job kind, one at a time, offline providers left to the caller", () => {
    const env = loadWorkerEnv(base);
    expect(env.WORKER_CAPABILITIES).toEqual(["developer_run", "qa_run", "delivery_build"]);
    expect(env.WORKER_CONCURRENCY).toBe(1);
    expect(env.WORKSPACE_HOST_PORT).toBeUndefined();
  });

  it("parses capabilities and rejects unknown kinds", () => {
    expect(
      loadWorkerEnv({ ...base, WORKER_CAPABILITIES: "delivery_build" }).WORKER_CAPABILITIES,
    ).toEqual(["delivery_build"]);
    expect(() => loadWorkerEnv({ ...base, WORKER_CAPABILITIES: "deploy" })).toThrow(
      /WORKER_CAPABILITIES/,
    );
  });

  it("requires local workspaces and a secret for the workspace host, without echoing values", () => {
    expect(() =>
      loadWorkerEnv({
        ...base,
        WORKSPACE_PROVIDER: "remote",
        WORKSPACE_HOST_URL: "https://h",
        WORKSPACE_HOST_SECRET: "s".repeat(40),
      }),
    ).toThrow(/WORKSPACE_PROVIDER/);
    expect(() => loadWorkerEnv({ ...base, WORKSPACE_HOST_PORT: "7443" })).toThrow(
      /WORKSPACE_HOST_SECRET/,
    );
    expect(() => loadWorkerEnv({ ...base, STORAGE_DRIVER: "s3" })).toThrow(/S3_BUCKET/);
    try {
      loadWorkerEnv({ ...base, DATABASE_URL: "mysql://user:hunter2@h/db" });
    } catch (error) {
      expect(String(error)).not.toContain("hunter2");
    }
  });
});
