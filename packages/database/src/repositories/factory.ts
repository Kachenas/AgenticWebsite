import type { ScaffoldRecord } from "@atlas/contracts";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { deliveries, projects, workspaces } from "../schema/index.js";

/** Website factory persistence (ADR-015): template selection, scaffolds, and deliveries. */

export interface ProjectTemplateRow {
  templateId: string | null;
  templateVersion: string | null;
  templateRationale: string | null;
  templateSelectedAt: Date | null;
  name: string;
}

export async function getProjectTemplate(
  executor: DbExecutor,
  projectId: string,
): Promise<ProjectTemplateRow | null> {
  const [row] = await executor
    .select({
      templateId: projects.templateId,
      templateVersion: projects.templateVersion,
      templateRationale: projects.templateRationale,
      templateSelectedAt: projects.templateSelectedAt,
      name: projects.name,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return row ?? null;
}

/** Record the template from an approved plan. Returns false if the project does not exist. */
export async function setProjectTemplate(
  executor: DbExecutor,
  projectId: string,
  template: { templateId: string; templateVersion: string; rationale: string },
): Promise<boolean> {
  const rows = await executor
    .update(projects)
    .set({
      templateId: template.templateId,
      templateVersion: template.templateVersion,
      templateRationale: template.rationale,
      templateSelectedAt: new Date(),
    })
    .where(eq(projects.id, projectId))
    .returning({ id: projects.id });
  return rows.length > 0;
}

export async function setWorkspaceScaffold(
  executor: DbExecutor,
  workspaceId: string,
  scaffold: ScaffoldRecord,
): Promise<void> {
  await executor.update(workspaces).set({ scaffold }).where(eq(workspaces.id, workspaceId));
}

export type DeliveryRow = typeof deliveries.$inferSelect;
export type DeliveryInsert = typeof deliveries.$inferInsert;

export async function insertDelivery(
  executor: DbExecutor,
  row: DeliveryInsert,
): Promise<DeliveryRow> {
  const [inserted] = await executor.insert(deliveries).values(row).returning();
  if (!inserted) throw new Error("delivery insert returned no row");
  return inserted;
}

export async function getDelivery(executor: DbExecutor, id: string): Promise<DeliveryRow | null> {
  const [row] = await executor.select().from(deliveries).where(eq(deliveries.id, id)).limit(1);
  return row ?? null;
}

export async function listDeliveries(
  executor: DbExecutor,
  projectId: string,
  limit = 50,
): Promise<DeliveryRow[]> {
  return executor
    .select()
    .from(deliveries)
    .where(eq(deliveries.projectId, projectId))
    .orderBy(desc(deliveries.createdAt), desc(deliveries.id))
    .limit(limit);
}

/** Update a delivery only while it is still `building` (completion is written once). */
export async function finishDelivery(
  executor: DbExecutor,
  id: string,
  patch: Partial<
    Pick<
      DeliveryInsert,
      | "status"
      | "head"
      | "checksPassed"
      | "packageArtifactId"
      | "reportDocumentId"
      | "previewUrl"
      | "error"
    >
  >,
): Promise<DeliveryRow | null> {
  const [row] = await executor
    .update(deliveries)
    .set({ ...patch, completedAt: new Date() })
    .where(and(eq(deliveries.id, id), eq(deliveries.status, "building")))
    .returning();
  return row ?? null;
}

/** Deliveries left `building` by instances that are no longer live (after a restart). */
export async function listBuildingDeliveries(executor: DbExecutor): Promise<DeliveryRow[]> {
  return executor
    .select()
    .from(deliveries)
    .where(inArray(deliveries.status, ["building"]));
}

/**
 * Take over a building delivery for this process (a worker, ADR-017): compare-and-swap on the
 * current owner, so only one process builds it however often the job is delivered.
 */
export async function claimDelivery(
  executor: DbExecutor,
  id: string,
  currentOwner: string | null,
  instanceId: string,
): Promise<boolean> {
  const rows = await executor
    .update(deliveries)
    .set({ instanceId })
    .where(
      and(
        eq(deliveries.id, id),
        eq(deliveries.status, "building"),
        currentOwner === null
          ? isNull(deliveries.instanceId)
          : eq(deliveries.instanceId, currentOwner),
      ),
    )
    .returning({ id: deliveries.id });
  return rows.length > 0;
}
