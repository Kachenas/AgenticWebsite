import {
  createDeliveryInputSchema,
  deliveryIdParamsSchema,
  projectIdParamsSchema,
  scaffoldInputSchema,
  templateIdParamsSchema,
} from "@atlas/contracts";
import type { Actor, ProjectRepository } from "@atlas/database";
import type { WebsiteFactory } from "@atlas/orchestrator";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { notFound, parseOrThrow } from "../errors.js";

export interface FactoryRouteOptions {
  factory: WebsiteFactory;
  projects: ProjectRepository;
  resolveActor: (request: FastifyRequest) => Actor;
}

/** Website factory: templates, scaffolds, and delivery packages (Phase 10, ADR-015). */
export function registerFactoryRoutes(app: FastifyInstance, options: FactoryRouteOptions): void {
  const { factory, projects } = options;
  const context = (request: FastifyRequest) => ({
    actor: options.resolveActor(request),
    correlationId: request.correlationId,
  });
  const requireProject = async (projectId: string) => {
    if (!(await projects.getById(projectId))) throw notFound("Project not found");
  };

  app.get("/templates", () => ({ items: factory.templates() }));

  app.get("/templates/:templateId", (request) => {
    const { templateId } = parseOrThrow(templateIdParamsSchema, request.params, "params");
    const template = factory.template(templateId);
    if (!template) throw notFound("Template not found");
    return template;
  });

  app.get("/projects/:projectId/template", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const detail = await factory.projectTemplate(projectId);
    if (!detail) throw notFound("Project not found");
    return detail;
  });

  /** Scaffold the approved template into the project's repository (idempotent). */
  app.post("/projects/:projectId/scaffold", async (request, reply) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const input = parseOrThrow(scaffoldInputSchema, request.body ?? {}, "body");
    await requireProject(projectId);
    const scaffold = await factory.scaffold(projectId, input, context(request));
    request.log.info({ projectId, commit: scaffold.commit }, "project scaffolded");
    return reply.code(201).send(scaffold);
  });

  app.get("/projects/:projectId/deliveries", async (request) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    await requireProject(projectId);
    return { items: await factory.listDeliveries(projectId) };
  });

  /** Build a delivery package in the background; poll `GET /deliveries/:id`. */
  app.post("/projects/:projectId/deliveries", async (request, reply) => {
    const { projectId } = parseOrThrow(projectIdParamsSchema, request.params, "params");
    const input = parseOrThrow(createDeliveryInputSchema, request.body ?? {}, "body");
    await requireProject(projectId);
    const delivery = await factory.createDelivery(projectId, input, context(request));
    request.log.info({ projectId, deliveryId: delivery.id }, "delivery started");
    return reply.code(202).send(delivery);
  });

  app.get("/deliveries/:deliveryId", async (request) => {
    const { deliveryId } = parseOrThrow(deliveryIdParamsSchema, request.params, "params");
    const delivery = await factory.getDelivery(deliveryId);
    if (!delivery) throw notFound("Delivery not found");
    return delivery;
  });
}
