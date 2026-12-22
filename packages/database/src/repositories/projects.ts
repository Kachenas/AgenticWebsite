import type { CreateProjectInput, Project } from "@atlas/contracts";
import { desc, eq } from "drizzle-orm";

import type { AtlasDatabase, DbExecutor } from "../client.js";
import { projects } from "../schema/index.js";
import { recordAudit, type Actor } from "./audit-logs.js";

export interface MutationContext {
  actor: Actor;
  correlationId: string;
}

export interface ProjectRepository {
  /** Create a project and its `project.created` audit record in one transaction. */
  create(input: CreateProjectInput, context: MutationContext): Promise<Project>;
  getById(id: string): Promise<Project | null>;
  /** Newest first. */
  list(options: { limit: number }): Promise<Project[]>;
}

type ProjectRow = typeof projects.$inferSelect;

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createProjectRepository(db: AtlasDatabase): ProjectRepository {
  return {
    async create(input, context) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(projects)
          .values({ name: input.name, description: input.description ?? null })
          .returning();
        if (!row) throw new Error("project insert returned no row");

        await recordAudit(tx, {
          projectId: row.id,
          actor: context.actor,
          action: "project.created",
          targetType: "project",
          targetId: row.id,
          metadata: { name: row.name },
          correlationId: context.correlationId,
        });

        return toProject(row);
      });
    },

    async getById(id) {
      const [row] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
      return row ? toProject(row) : null;
    },

    async list({ limit }) {
      const rows = await db
        .select()
        .from(projects)
        .orderBy(desc(projects.createdAt), desc(projects.id))
        .limit(limit);
      return rows.map(toProject);
    },
  };
}

/**
 * Lock a project row for the rest of the transaction (serialises per-project writes such as
 * document versioning and run creation). Returns false if the project does not exist.
 */
export async function lockProject(executor: DbExecutor, projectId: string): Promise<boolean> {
  const rows = await executor
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  return rows.length > 0;
}

/** Set a project's status (idempotent). Returns false if the project does not exist. */
export async function setProjectStatus(
  executor: DbExecutor,
  projectId: string,
  status: "draft" | "active" | "archived",
): Promise<boolean> {
  const rows = await executor
    .update(projects)
    .set({ status })
    .where(eq(projects.id, projectId))
    .returning({ id: projects.id });
  return rows.length > 0;
}
