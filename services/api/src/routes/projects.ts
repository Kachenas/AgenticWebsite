import {
  createProjectInputSchema,
  listProjectsQuerySchema,
  projectIdParamsSchema,
} from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { notFound, parseOrThrow } from "../errors.js";

export interface ProjectRouteOptions {
  projects: ProjectRepository;
  /** Resolves the acting principal. Single-user local mode until the authentication ADR. */
  resolveActor: (request: FastifyRequest) => Actor;
}

export function registerProjectRoutes(app: FastifyInstance, options: ProjectRouteOptions): void {
  app.post("/projects", async (request, reply) => {
    const input = parseOrThrow(createProjectInputSchema, request.body, "body");
    const project = await options.projects.create(input, {
      actor: options.resolveActor(request),
      correlationId: request.correlationId,
    });
    request.log.info({ projectId: project.id }, "project created");
    return reply.code(201).header("location", `/projects/${project.id}`).send(project);
  });

  app.get("/projects", async (request) => {
    const query = parseOrThrow(listProjectsQuerySchema, request.query, "query");
    const items = await options.projects.list({ limit: query.limit });
    return { items };
  });

  app.get("/projects/:projectId", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const project = await options.projects.getById(projectId);
    if (!project) throw notFound("Project not found");
    return project;
  });
}
