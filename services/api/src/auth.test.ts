import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { buildApp, type AppDependencies } from "./app.js";
import { SESSION_COOKIE, SessionSigner } from "./auth.js";

const TOKEN = "t".repeat(40);
const OFFICE = "http://localhost:5173";

function fakeProjects(): AppDependencies["projects"] {
  return {
    create: (input) =>
      Promise.resolve({
        id: "6f1c2d1e-8a7b-4c3d-9e2f-1a2b3c4d5e6f",
        name: input.name,
        description: input.description ?? null,
        status: "draft",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    list: () => Promise.resolve([]),
    getById: () => Promise.resolve(null),
  };
}

let app: FastifyInstance | undefined;
async function setup() {
  app = await buildApp({
    projects: fakeProjects(),
    readinessChecks: {},
    auth: {
      mode: "token",
      accessToken: TOKEN,
      sessionTtlMs: 60_000,
      allowedOrigins: [OFFICE],
      secureCookies: false,
    },
  });
  return app;
}
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function signIn(server: FastifyInstance): Promise<string> {
  const res = await server.inject({
    method: "POST",
    url: "/auth/session",
    headers: { origin: OFFICE },
    payload: { token: TOKEN },
  });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE);
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
  return `${SESSION_COOKIE}=${cookie?.value ?? ""}`;
}

describe("authentication (token mode)", () => {
  it("keeps health and readiness public but protects everything else", async () => {
    const server = await setup();
    expect((await server.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    const denied = await server.inject({ method: "GET", url: "/projects" });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("accepts the bearer token for scripts and a session cookie for the office", async () => {
    const server = await setup();
    expect(
      (
        await server.inject({
          method: "GET",
          url: "/projects",
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await server.inject({
          method: "GET",
          url: "/projects",
          headers: { authorization: `Bearer ${TOKEN}x` },
        })
      ).statusCode,
    ).toBe(401);
    const cookie = await signIn(server);
    expect(
      (await server.inject({ method: "GET", url: "/projects", headers: { cookie } })).statusCode,
    ).toBe(200);
    const session = await server.inject({
      method: "GET",
      url: "/auth/session",
      headers: { cookie },
    });
    expect(session.json()).toMatchObject({ user: { id: "owner", role: "owner" } });
  });

  it("refuses cookie-authenticated writes from other origins or without an origin", async () => {
    const server = await setup();
    const cookie = await signIn(server);
    const post = (headers: Record<string, string>) =>
      server.inject({
        method: "POST",
        url: "/projects",
        headers: { cookie, ...headers },
        payload: { name: "Hotel" },
      });
    expect((await post({ origin: OFFICE })).statusCode).toBe(201);
    expect((await post({ origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await post({})).statusCode).toBe(403);
    // A bearer token is not an ambient credential: no origin is needed.
    const scripted = await server.inject({
      method: "POST",
      url: "/projects",
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { name: "Hotel" },
    });
    expect(scripted.statusCode).toBe(201);
  });

  it("rejects tampered or expired sessions and rate-limits failed sign-ins", async () => {
    const server = await setup();
    const cookie = await signIn(server);
    const tampered = cookie.replace(/\.owner\./, ".admin.");
    expect(
      (await server.inject({ method: "GET", url: "/projects", headers: { cookie: tampered } }))
        .statusCode,
    ).toBe(401);
    const signer = new SessionSigner(TOKEN);
    const expired = signer.issue({ id: "owner", role: "owner" }, 1_000, Date.now() - 10_000).value;
    expect(
      (
        await server.inject({
          method: "GET",
          url: "/projects",
          headers: { cookie: `${SESSION_COOKIE}=${expired}` },
        })
      ).statusCode,
    ).toBe(401);
    // A session signed with a different token (e.g. after rotation) is invalid.
    const other = new SessionSigner("o".repeat(40)).issue(
      { id: "owner", role: "owner" },
      60_000,
    ).value;
    expect(
      (
        await server.inject({
          method: "GET",
          url: "/projects",
          headers: { cookie: `${SESSION_COOKIE}=${other}` },
        })
      ).statusCode,
    ).toBe(401);

    const attempt = () =>
      server.inject({
        method: "POST",
        url: "/auth/session",
        headers: { origin: OFFICE },
        payload: { token: "wrong" },
      });
    for (let i = 0; i < 5; i++) expect((await attempt()).statusCode).toBe(401);
    expect((await attempt()).statusCode).toBe(429);
    expect(
      (
        await server.inject({
          method: "POST",
          url: "/auth/session",
          headers: { origin: OFFICE },
          payload: { token: TOKEN },
        })
      ).statusCode,
    ).toBe(429);
  });

  it("signs out by clearing the cookie and refuses sign-in from foreign origins", async () => {
    const server = await setup();
    const out = await server.inject({ method: "DELETE", url: "/auth/session" });
    expect(out.statusCode).toBe(204);
    expect(out.cookies.find((c) => c.name === SESSION_COOKIE)?.value).toBe("");
    const foreign = await server.inject({
      method: "POST",
      url: "/auth/session",
      headers: { origin: "https://evil.example" },
      payload: { token: TOKEN },
    });
    expect(foreign.statusCode).toBe(403);
  });

  it("refuses short access tokens", async () => {
    await expect(
      buildApp({
        projects: fakeProjects(),
        readinessChecks: {},
        auth: {
          mode: "token",
          accessToken: "short",
          sessionTtlMs: 1,
          allowedOrigins: [OFFICE],
          secureCookies: false,
        },
      }),
    ).rejects.toThrow(/at least 32/);
  });
});
