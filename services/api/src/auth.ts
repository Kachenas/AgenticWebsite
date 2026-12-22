import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import cookie from "@fastify/cookie";
import { createSessionInputSchema, type Role, type Session } from "@atlas/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { HttpError, parseOrThrow } from "./errors.js";

/**
 * Local single-owner authentication (Phase 7, ADR-011).
 *
 * The owner proves possession of `ATLAS_ACCESS_TOKEN` once (POST /auth/session) and receives a
 * signed, HttpOnly, SameSite=Strict session cookie. Scripts may instead send the token as a
 * bearer token. Every route except health, readiness, and session management requires one of
 * the two. Cookie-authenticated writes must come from an allowed origin. Authorization (e.g.
 * deciding approvals) is checked against the authenticated user's role on the server.
 */

export const SESSION_COOKIE = "atlas_session";
const PUBLIC_ROUTES = new Set(["/health", "/ready", "/auth/session"]);
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 5;
export const MIN_ACCESS_TOKEN_LENGTH = 32;

export interface AuthUser {
  id: string;
  role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the auth hook on authenticated requests. */
    user: AuthUser | null;
  }
}

export type AuthConfig =
  | {
      mode: "token";
      accessToken: string;
      sessionTtlMs: number;
      /** Origins allowed to make cookie-authenticated writes (the office). */
      allowedOrigins: readonly string[];
      secureCookies: boolean;
    }
  /** Tests only: every request is the given user. Never used by the server. */
  | { mode: "disabled"; user: AuthUser };

export const OWNER: AuthUser = { id: "owner", role: "owner" };

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Sessions are stateless HMAC-signed values; rotating the access token invalidates them all. */
export class SessionSigner {
  private readonly key: Buffer;

  constructor(accessToken: string) {
    this.key = createHmac("sha256", "atlas-session-v1").update(accessToken).digest();
  }

  issue(user: AuthUser, ttlMs: number, now = Date.now()): { value: string; expiresAt: Date } {
    const expiresAt = new Date(now + ttlMs);
    const body = `v1.${user.id}.${user.role}.${String(expiresAt.getTime())}.${randomBytes(12).toString("base64url")}`;
    return { value: `${body}.${this.sign(body)}`, expiresAt };
  }

  verify(value: string, now = Date.now()): { user: AuthUser; expiresAt: Date } | null {
    const parts = value.split(".");
    if (parts.length !== 6 || parts[0] !== "v1") return null;
    const signature = parts.pop() ?? "";
    const body = parts.join(".");
    if (!safeEqual(signature, this.sign(body))) return null;
    const [, id, role, expires] = parts;
    const expiresAt = new Date(Number(expires));
    if (!id || role !== "owner" || !(expiresAt.getTime() > now)) return null;
    return { user: { id, role }, expiresAt };
  }

  private sign(body: string): string {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }
}

/** Fixed-window failure counter per client address, for the login endpoint. */
class LoginLimiter {
  private readonly failures = new Map<string, { count: number; since: number }>();

  blocked(key: string, now = Date.now()): boolean {
    const entry = this.failures.get(key);
    if (!entry || now - entry.since > LOGIN_WINDOW_MS) return false;
    return entry.count >= LOGIN_MAX_FAILURES;
  }

  fail(key: string, now = Date.now()): void {
    const entry = this.failures.get(key);
    if (!entry || now - entry.since > LOGIN_WINDOW_MS)
      this.failures.set(key, { count: 1, since: now });
    else entry.count += 1;
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}

/** Which permissions each role holds. A single owner today; more roles come with multi-user. */
const ROLE_GRANTS: Readonly<Record<Role, readonly Role[]>> = { owner: ["owner"] };

export function requireRole(request: FastifyRequest, role: Role): AuthUser {
  if (!request.user) throw new HttpError(401, "unauthorized", "Authentication required");
  if (!ROLE_GRANTS[request.user.role].includes(role)) {
    throw new HttpError(403, "forbidden", "Your role does not allow this action");
  }
  return request.user;
}

export interface Authenticator {
  /** Authenticate a Socket.IO handshake (cookie header or `auth.token`). */
  authenticateHandshake(
    headers: { cookie?: string | undefined; origin?: string | undefined },
    token: unknown,
  ): AuthUser | null;
}

/** Register cookie parsing, the auth hook, and session routes. */
export async function registerAuth(
  app: FastifyInstance,
  config: AuthConfig,
): Promise<Authenticator> {
  await app.register(cookie);
  app.decorateRequest("user", null);

  if (config.mode === "disabled") {
    app.addHook("onRequest", (request, _reply, done) => {
      request.user = config.user;
      done();
    });
    app.get("/auth/session", () => ({
      user: config.user,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }));
    return { authenticateHandshake: () => config.user };
  }

  if (config.accessToken.length < MIN_ACCESS_TOKEN_LENGTH) {
    throw new Error(
      `The access token must be at least ${String(MIN_ACCESS_TOKEN_LENGTH)} characters`,
    );
  }
  const signer = new SessionSigner(config.accessToken);
  const limiter = new LoginLimiter();
  const allowed = new Set(config.allowedOrigins);

  const fromBearer = (header: string | undefined): AuthUser | null => {
    if (!header?.startsWith("Bearer ")) return null;
    return safeEqual(header.slice(7), config.accessToken) ? OWNER : null;
  };
  const fromCookie = (value: string | undefined) => (value ? signer.verify(value) : null);

  const authenticate = (request: FastifyRequest): void => {
    const path = request.url.split("?")[0] ?? "";
    if (PUBLIC_ROUTES.has(path)) return;
    const bearer = fromBearer(request.headers.authorization);
    if (bearer) {
      request.user = bearer;
      return;
    }
    const session = fromCookie(request.cookies[SESSION_COOKIE]);
    if (!session) throw new HttpError(401, "unauthorized", "Authentication required");
    // Cookies are sent automatically by browsers; only the office may use them to change state.
    if (UNSAFE_METHODS.has(request.method)) {
      const origin = request.headers.origin;
      if (!origin || !allowed.has(origin)) {
        throw new HttpError(
          403,
          "forbidden",
          "Requests that change state must come from the office",
        );
      }
    }
    request.user = session.user;
  };
  app.addHook("onRequest", (request, _reply, done) => {
    try {
      authenticate(request);
      done();
    } catch (error) {
      done(error as Error);
    }
  });

  const setCookie = (reply: FastifyReply, value: string, expires: Date) =>
    reply.setCookie(SESSION_COOKIE, value, {
      httpOnly: true,
      sameSite: "strict",
      secure: config.secureCookies,
      path: "/",
      expires,
    });

  app.post("/auth/session", async (request, reply): Promise<Session> => {
    const key = request.ip;
    if (limiter.blocked(key)) {
      throw new HttpError(429, "rate_limited", "Too many failed sign-in attempts; wait a minute");
    }
    const origin = request.headers.origin;
    if (origin && !allowed.has(origin))
      throw new HttpError(403, "forbidden", "Sign-in must come from the office");
    const { token } = parseOrThrow(createSessionInputSchema, request.body, "body");
    if (!safeEqual(token, config.accessToken)) {
      limiter.fail(key);
      request.log.warn({ ip: request.ip }, "failed sign-in attempt");
      throw new HttpError(401, "unauthorized", "Invalid access token");
    }
    limiter.reset(key);
    const issued = signer.issue(OWNER, config.sessionTtlMs);
    setCookie(reply, issued.value, issued.expiresAt);
    request.log.info({ userId: OWNER.id }, "signed in");
    return { user: OWNER, expiresAt: issued.expiresAt.toISOString() };
  });

  app.get("/auth/session", (request): Session => {
    const session = fromCookie(request.cookies[SESSION_COOKIE]);
    if (!session) throw new HttpError(401, "unauthorized", "Not signed in");
    return { user: session.user, expiresAt: session.expiresAt.toISOString() };
  });

  app.delete("/auth/session", (_request, reply) => {
    void reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.code(204).send();
  });

  return {
    authenticateHandshake: (headers, token) => {
      if (typeof token === "string" && safeEqual(token, config.accessToken)) return OWNER;
      if (headers.origin && !allowed.has(headers.origin)) return null;
      const value = app.parseCookie(headers.cookie ?? "")[SESSION_COOKIE];
      return fromCookie(value)?.user ?? null;
    },
  };
}
