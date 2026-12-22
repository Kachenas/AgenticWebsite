import { randomUUID } from "node:crypto";

import {
  clarificationRequestSchema,
  projectPlanSchema,
  requirementsSchema,
  type DocumentType,
} from "@atlas/contracts";
import {
  createDocument,
  getDocumentsByIds,
  nextDocumentVersion,
  type Actor,
  type AtlasDatabase,
  type DbExecutor,
  type DocumentRow,
} from "@atlas/database";
import type { ObjectStorage } from "@atlas/storage";
import { z } from "zod";

/** JSON document shapes written by the planning workflow; validated again on read. */
export const briefContentSchema = z.object({ brief: z.string() });
export const clarificationRequestContentSchema = z.object({
  summary: z.string(),
  clarification: clarificationRequestSchema,
});
export const clarificationResponseContentSchema = z.object({
  requestDocumentId: z.string(),
  answers: z.array(z.object({ questionId: z.string(), answer: z.string() })),
});
export const requirementsContentSchema = z.object({
  summary: z.string(),
  requirements: requirementsSchema,
});
export const planTemplateSchema = z.object({
  templateId: z.string(),
  templateVersion: z.string(),
  rationale: z.string(),
});
export const projectPlanContentSchema = z.object({
  summary: z.string(),
  requirementsDocumentId: z.string(),
  plan: projectPlanSchema,
  /** Website template chosen with the plan (ADR-015); absent in plans written before Phase 10. */
  template: planTemplateSchema.nullable().optional(),
});

export interface PendingDocument {
  id: string;
  type: DocumentType;
  title: string;
  content: unknown;
}

export interface StoredDocument {
  doc: PendingDocument;
  uri: string;
  sizeBytes: number;
  sha256: string;
}

export function pendingDocument(
  type: DocumentType,
  title: string,
  content: unknown,
): PendingDocument {
  return { id: randomUUID(), type, title, content };
}

/**
 * Writes document bytes to storage and metadata to PostgreSQL (ADR-005). Bytes are written first;
 * callers insert metadata inside their transaction and call `discard` if it fails.
 */
export class DocumentStore {
  constructor(
    private readonly db: AtlasDatabase,
    private readonly storage: ObjectStorage,
  ) {}

  async store(projectId: string, docs: PendingDocument[]): Promise<StoredDocument[]> {
    const stored: StoredDocument[] = [];
    try {
      for (const doc of docs) {
        const key = `projects/${projectId}/${doc.type.replaceAll("_", "-")}/${doc.id}.json`;
        const object = await this.storage.put(key, JSON.stringify(doc.content, null, 2));
        stored.push({ doc, ...object });
      }
    } catch (error) {
      await this.discard(stored);
      throw error;
    }
    return stored;
  }

  /** Insert metadata rows; call inside a transaction holding the project lock. */
  async insert(
    tx: DbExecutor,
    projectId: string,
    stored: StoredDocument[],
    agentRunId: string | null,
    createdBy: Actor,
  ): Promise<void> {
    for (const { doc, uri, sizeBytes, sha256 } of stored) {
      const version = await nextDocumentVersion(tx, projectId, doc.type);
      await createDocument(tx, {
        id: doc.id,
        projectId,
        type: doc.type,
        title: `${doc.title} v${String(version)}`,
        storageUri: uri,
        contentType: "application/json",
        sizeBytes,
        sha256,
        agentRunId,
        createdBy,
        version,
      });
    }
  }

  async discard(stored: { uri: string }[]): Promise<void> {
    await Promise.allSettled(stored.map((s) => this.storage.delete(s.uri)));
  }

  async readJson(row: DocumentRow): Promise<unknown> {
    const bytes = await this.storage.get(row.storageUri);
    return JSON.parse(bytes.toString("utf8")) as unknown;
  }

  /** Read and validate a document by id; throws if missing or malformed. */
  async readById<T>(executor: DbExecutor, id: string, schema: z.ZodType<T>): Promise<T> {
    const [row] = await getDocumentsByIds(executor, [id]);
    if (!row) throw new Error(`document ${id} is missing`);
    return schema.parse(await this.readJson(row));
  }
}
