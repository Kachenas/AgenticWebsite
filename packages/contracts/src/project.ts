import { z } from "zod";

import { projectStatusSchema } from "./statuses.js";

export const PROJECT_NAME_MAX_LENGTH = 200;
export const PROJECT_DESCRIPTION_MAX_LENGTH = 10_000;

/** Request body for `POST /projects`. Unknown keys are rejected. */
export const createProjectInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX_LENGTH),
  description: z.string().trim().max(PROJECT_DESCRIPTION_MAX_LENGTH).optional(),
});
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

export const projectIdSchema = z.uuid();

export const projectIdParamsSchema = z.strictObject({
  projectId: projectIdSchema,
});

/** Project as returned by the API. */
export const projectSchema = z.strictObject({
  id: projectIdSchema,
  name: z.string(),
  description: z.string().nullable(),
  status: projectStatusSchema,
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type Project = z.infer<typeof projectSchema>;

export const LIST_PROJECTS_MAX_LIMIT = 100;

export const listProjectsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(LIST_PROJECTS_MAX_LIMIT).default(50),
});
export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>;
