import type { ActorType, DocumentType } from "@atlas/contracts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import type { DbExecutor } from "../client.js";
import { documents } from "../schema/index.js";

export type DocumentRow = typeof documents.$inferSelect;

export interface CreateDocumentInput {
  /** Pre-generated so the storage key can include it before the row exists. */
  id: string;
  projectId: string;
  type: DocumentType;
  title: string;
  storageUri: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  agentRunId: string | null;
  createdBy: { type: ActorType; id: string };
}

/**
 * Next version number for (project, type). Call inside a transaction that holds the project
 * row lock (`lockProject`); the unique constraint is the final guard.
 */
export async function nextDocumentVersion(
  executor: DbExecutor,
  projectId: string,
  type: DocumentType,
): Promise<number> {
  const [row] = await executor
    .select({ max: sql<number | null>`max(${documents.version})` })
    .from(documents)
    .where(and(eq(documents.projectId, projectId), eq(documents.type, type)));
  return (row?.max ?? 0) + 1;
}

export async function createDocument(
  executor: DbExecutor,
  input: CreateDocumentInput & { version: number },
): Promise<DocumentRow> {
  const [row] = await executor
    .insert(documents)
    .values({
      id: input.id,
      projectId: input.projectId,
      type: input.type,
      title: input.title,
      storageUri: input.storageUri,
      version: input.version,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      agentRunId: input.agentRunId,
      createdByType: input.createdBy.type,
      createdById: input.createdBy.id,
    })
    .returning();
  if (!row) throw new Error("document insert returned no row");
  return row;
}

export async function getDocument(executor: DbExecutor, id: string): Promise<DocumentRow | null> {
  const [row] = await executor.select().from(documents).where(eq(documents.id, id)).limit(1);
  return row ?? null;
}

export async function getDocumentsByIds(
  executor: DbExecutor,
  ids: readonly string[],
): Promise<DocumentRow[]> {
  if (ids.length === 0) return [];
  return executor
    .select()
    .from(documents)
    .where(inArray(documents.id, [...ids]));
}

export async function listDocuments(
  executor: DbExecutor,
  projectId: string,
  type?: DocumentType,
): Promise<DocumentRow[]> {
  return executor
    .select()
    .from(documents)
    .where(
      type
        ? and(eq(documents.projectId, projectId), eq(documents.type, type))
        : eq(documents.projectId, projectId),
    )
    .orderBy(desc(documents.createdAt), desc(documents.version));
}

/** Documents produced by the given runs, oldest first. */
export async function listDocumentsForRuns(
  executor: DbExecutor,
  runIds: readonly string[],
): Promise<Pick<DocumentRow, "id" | "agentRunId">[]> {
  if (runIds.length === 0) return [];
  return executor
    .select({ id: documents.id, agentRunId: documents.agentRunId })
    .from(documents)
    .where(inArray(documents.agentRunId, [...runIds]))
    .orderBy(asc(documents.createdAt));
}
