import { describe, expect, it } from "vitest";

import { QUEUE_NAMES, connectionFromUrl, jobIdFor } from "./index.js";

describe("queue configuration", () => {
  it("parses Redis URLs, including TLS, credentials, and database", () => {
    expect(connectionFromUrl("redis://127.0.0.1:6379")).toMatchObject({
      host: "127.0.0.1",
      port: 6379,
      maxRetriesPerRequest: null,
    });
    const tls = connectionFromUrl("rediss://default:s%40cret@cache.internal:6380/2");
    expect(tls).toMatchObject({
      host: "cache.internal",
      port: 6380,
      username: "default",
      password: "s@cret",
      db: 2,
      tls: {},
    });
    expect(() => connectionFromUrl("http://x")).toThrow(/redis/);
  });

  it("derives one job id per run, so dispatching the same work twice is ignored", () => {
    const id = "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f";
    expect(jobIdFor({ kind: "developer_run", id, correlationId: "a" })).toBe(
      jobIdFor({ kind: "developer_run", id, correlationId: "b" }),
    );
    expect(jobIdFor({ kind: "qa_run", id, correlationId: "a" })).not.toBe(
      jobIdFor({ kind: "developer_run", id, correlationId: "a" }),
    );
    expect(new Set(Object.values(QUEUE_NAMES)).size).toBe(3);
  });
});
