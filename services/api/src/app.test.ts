import { randomUUID } from "node:crypto";

import { OWNER } from "./auth.js";
import { apiErrorSchema, projectSchema, readinessSchema, type Project } from "@atlas/contracts";
import type { MutationContext, ProjectRepository } from "@atlas/database";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { BODY_LIMIT_BYTES, buildApp, type AppDependencies } from "./app.js";

/** In-memory repository fake that records mutation context. */
function fakeProjects(): ProjectRepository & { contexts: MutationContext[]; items: Project[] } {
  const items: Project[] = [];
  const contexts: MutationContext[] = [];
  return {
    items,
    contexts,
    async create(input, context) {
      contexts.push(context);
      const now = new Date().toISOString();
      const project: Project = {
        id: randomUUID(),
        name: input.name,
        description: input.description ?? null,
        status: "draft",
        createdAt: now,
        updatedAt: now,
      };
      items.unshift(project);
      return Promise.resolve(project);
    },
    async getById(id) {
      return Promise.resolve(items.find((p) => p.id === id) ?? null);
    },
    async list({ limit }) {
      return Promise.resolve(items.slice(0, limit));
    },
  };
}

const up = () => Promise.resolve();
const down = () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5442"));

let app: FastifyInstance | undefined;

async function setup(overrides: Partial<AppDependencies> = {}, readinessTimeoutMs?: number) {
  const projects = fakeProjects();
  app = await buildApp(
    {
      projects,
      readinessChecks: { postgres: up, redis: up },
      auth: { mode: "disabled", user: OWNER },
      ...overrides,
    },
    readinessTimeoutMs === undefined ? {} : { readinessTimeoutMs },
  );
  return { app, projects };
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("GET /health", () => {
  it("returns ok without touching dependencies", async () => {
    const { app } = await setup({ readinessChecks: { postgres: down } });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });
});

describe("GET /ready", () => {
  it("is ready when every dependency is up", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(200);
    const body = readinessSchema.parse(res.json());
    expect(body.status).toBe("ready");
    expect(Object.keys(body.checks).sort()).toEqual(["postgres", "redis"]);
  });

  it("returns 503 and hides raw error details when a dependency is down", async () => {
    const { app } = await setup({ readinessChecks: { postgres: down, redis: up } });
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(503);
    const body = readinessSchema.parse(res.json());
    expect(body.status).toBe("not_ready");
    expect(body.checks["postgres"]).toMatchObject({ status: "down", error: "unavailable" });
    expect(body.checks["redis"]?.status).toBe("up");
    expect(res.body).not.toContain("ECONNREFUSED");
  });

  it("reports a hung dependency as a timeout", async () => {
    const hang = () => new Promise<void>(() => undefined);
    const { app } = await setup({ readinessChecks: { redis: hang } }, 50);
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(503);
    expect(readinessSchema.parse(res.json()).checks["redis"]?.error).toBe("timeout");
  });
});

describe("POST /projects", () => {
  it("creates a project and returns 201 with a Location header", async () => {
    const { app, projects } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "Boutique hotel", description: "Marketing site" },
    });
    expect(res.statusCode).toBe(201);
    const project = projectSchema.parse(res.json());
    expect(res.headers.location).toBe(`/projects/${project.id}`);
    expect(projects.contexts[0]?.actor).toEqual({ type: "user", id: "owner" });
  });

  it("passes a valid caller correlation id through to the repository and response", async () => {
    const { app, projects } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      headers: { "x-correlation-id": "brief-42" },
      payload: { name: "x" },
    });
    expect(res.headers["x-correlation-id"]).toBe("brief-42");
    expect(projects.contexts[0]?.correlationId).toBe("brief-42");
  });

  it("replaces an invalid correlation id with the request id", async () => {
    const { app, projects } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      headers: { "x-correlation-id": "bad value\nwith newline" },
      payload: { name: "x" },
    });
    const requestId = res.headers["x-request-id"];
    expect(typeof requestId).toBe("string");
    expect(projects.contexts[0]?.correlationId).toBe(requestId);
  });

  it("ignores a caller-supplied x-request-id", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-request-id": "attacker-chosen" },
    });
    expect(res.headers["x-request-id"]).not.toBe("attacker-chosen");
  });

  it("rejects invalid input with field-level issues", async () => {
    const { app, projects } = await setup();
    const res = await app.inject({ method: "POST", url: "/projects", payload: { name: "" } });
    expect(res.statusCode).toBe(400);
    const body = apiErrorSchema.parse(res.json());
    expect(body.error.code).toBe("validation_error");
    expect(body.error.issues?.[0]?.path).toBe("body.name");
    expect(projects.items).toHaveLength(0);
  });

  it("rejects attempts to set server-owned fields", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "x", status: "archived" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects malformed JSON with the standard error shape", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
    expect(apiErrorSchema.parse(res.json()).error.code).toBe("validation_error");
  });

  it("rejects bodies over the size limit", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "x", description: "a".repeat(BODY_LIMIT_BYTES) },
    });
    expect(res.statusCode).toBe(413);
  });

  it("returns a generic 500 without leaking internal error details", async () => {
    const projects = fakeProjects();
    projects.create = () => Promise.reject(new Error("password=hunter2 connection failed"));
    const { app } = await setup({ projects });
    const res = await app.inject({ method: "POST", url: "/projects", payload: { name: "x" } });
    expect(res.statusCode).toBe(500);
    const body = apiErrorSchema.parse(res.json());
    expect(body.error).toMatchObject({ code: "internal_error", message: "Internal server error" });
    expect(res.body).not.toContain("hunter2");
  });
});

describe("GET /projects/:projectId", () => {
  it("returns a stored project", async () => {
    const { app } = await setup();
    const created = await app.inject({ method: "POST", url: "/projects", payload: { name: "x" } });
    const { id } = projectSchema.parse(created.json());

    const res = await app.inject({ method: "GET", url: `/projects/${id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(created.json());
  });

  it("returns 404 for an unknown id", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: `/projects/${randomUUID()}` });
    expect(res.statusCode).toBe(404);
    expect(apiErrorSchema.parse(res.json()).error.code).toBe("not_found");
  });

  it("returns 400 for a non-UUID id", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/projects/not-a-uuid" });
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /projects", () => {
  it("lists projects with a bounded limit", async () => {
    const { app } = await setup();
    for (const name of ["a", "b", "c"]) {
      await app.inject({ method: "POST", url: "/projects", payload: { name } });
    }
    const res = await app.inject({ method: "GET", url: "/projects?limit=2" });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ items: unknown[] }>().items).toHaveLength(2);

    const tooMany = await app.inject({ method: "GET", url: "/projects?limit=1000" });
    expect(tooMany.statusCode).toBe(400);
  });
});

describe("unknown routes", () => {
  it("return the standard 404 error shape", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(apiErrorSchema.parse(res.json()).error.code).toBe("not_found");
  });
});
