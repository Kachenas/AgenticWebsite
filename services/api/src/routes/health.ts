import type { FastifyInstance } from "fastify";

import { evaluateReadiness, type ReadinessCheck } from "../readiness.js";

export interface HealthRouteOptions {
  readinessChecks: Readonly<Record<string, ReadinessCheck>>;
  readinessTimeoutMs?: number;
}

export function registerHealthRoutes(app: FastifyInstance, options: HealthRouteOptions): void {
  /** Liveness: the process is up and serving HTTP. Does not touch dependencies. */
  app.get("/health", () => ({ status: "ok" as const }));

  /** Readiness: required dependencies (PostgreSQL, Redis) are reachable. 503 when any is down. */
  app.get("/ready", async (request, reply) => {
    const readiness = await evaluateReadiness(options.readinessChecks, {
      ...(options.readinessTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.readinessTimeoutMs }),
      onFailure: ({ name, error }) => {
        request.log.warn({ dependency: name, err: error }, "readiness check failed");
      },
    });
    return reply.code(readiness.status === "ready" ? 200 : 503).send(readiness);
  });
}
