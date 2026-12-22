import { apiErrorSchema, projectSchema, readinessSchema } from "@atlas/contracts";
import { OWNER } from "../src/auth.js";
import { createProjectRepository, listAuditForTarget } from "@atlas/database";
import {
  createTestDatabase,
  resolveTestAdminUrl,
  type TestDatabase,
} from "@atlas/database/testing";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";

let testDb: TestDatabase;
let redis: Redis;
let app: FastifyInstance;

beforeAll(async () => {
  const redisUrl = process.env["REDIS_URL"];
  if (!redisUrl) throw new Error("REDIS_URL is required for integration tests (see .env.example)");

  testDb = await createTestDatabase(resolveTestAdminUrl());
  redis = new Redis(redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
  await redis.connect();

  app = await buildApp({
    auth: { mode: "disabled", user: OWNER },
    projects: createProjectRepository(testDb.db),
    readinessChecks: {
      postgres: () => testDb.ping(),
      redis: async () => {
        await redis.ping();
      },
    },
  });
});

afterAll(async () => {
  await app.close();
  await redis.quit();
  await testDb.destroy();
});

describe("API against real PostgreSQL and Redis", () => {
  it("reports ready when both dependencies are reachable", async () => {
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(200);
    const body = readinessSchema.parse(res.json());
    expect(body.checks["postgres"]?.status).toBe("up");
    expect(body.checks["redis"]?.status).toBe("up");
  });

  it("creates a project, retrieves it, and records an audit entry", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/projects",
      headers: { "x-correlation-id": "it-create-1" },
      payload: {
        name: "Boutique hotel",
        description:
          "Responsive marketing website with room listings, inquiry form, gallery, and location.",
      },
    });
    expect(created.statusCode).toBe(201);
    const project = projectSchema.parse(created.json());

    const fetched = await app.inject({ method: "GET", url: `/projects/${project.id}` });
    expect(fetched.statusCode).toBe(200);
    expect(projectSchema.parse(fetched.json())).toEqual(project);

    const listed = await app.inject({ method: "GET", url: "/projects" });
    expect(listed.json<{ items: { id: string }[] }>().items.map((p) => p.id)).toContain(project.id);

    const audit = await listAuditForTarget(testDb.db, {
      targetType: "project",
      targetId: project.id,
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "project.created",
      actor: { type: "user", id: "owner" },
      correlationId: "it-create-1",
    });
  });

  it("does not persist invalid projects", async () => {
    const before = await app.inject({ method: "GET", url: "/projects?limit=100" });
    const res = await app.inject({ method: "POST", url: "/projects", payload: { name: " " } });
    expect(res.statusCode).toBe(400);
    expect(apiErrorSchema.parse(res.json()).error.code).toBe("validation_error");
    const after = await app.inject({ method: "GET", url: "/projects?limit=100" });
    expect(after.json()).toEqual(before.json());
  });

  it("reports not ready when PostgreSQL is unreachable", async () => {
    const broken = await buildApp(
      {
        auth: { mode: "disabled", user: OWNER },
        projects: createProjectRepository(testDb.db),
        readinessChecks: {
          postgres: async () => {
            const { createDatabase } = await import("@atlas/database");
            const unreachable = createDatabase({
              connectionString: "postgresql://atlas:x@127.0.0.1:1/atlas",
              connectionTimeoutMs: 500,
            });
            try {
              await unreachable.ping();
            } finally {
              await unreachable.close();
            }
          },
        },
      },
      { readinessTimeoutMs: 1_000 },
    );
    try {
      const res = await broken.inject({ method: "GET", url: "/ready" });
      expect(res.statusCode).toBe(503);
      expect(readinessSchema.parse(res.json()).checks["postgres"]?.status).toBe("down");
    } finally {
      await broken.close();
    }
  });
});
