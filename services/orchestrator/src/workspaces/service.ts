import {
  TERMINAL_AGENT_STATUSES,
  type AgentRunError,
  type Workspace,
  type WorkspaceDetail,
  type WorkspaceResourceLimits,
} from "@atlas/contracts";
import {
  LIVE_WORKSPACE_STATUS_LIST,
  PG_ERROR_CODES,
  getLiveWorkspace,
  getPgErrorDetails,
  getWorkspace,
  getWorkspaceForUpdate,
  insertWorkspace,
  listWorkspaces,
  listWorkspacesByStatus,
  lockProject,
  recordAudit,
  schema,
  updateWorkspace,
  type Actor,
  type AtlasDatabase,
  type WorkspaceRow,
} from "@atlas/database";
import {
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_MAX_WRITE_BYTES,
  WorkspaceError,
  WorkspaceSession,
  type WorkspaceProvider,
} from "@atlas/workspace";
import { and, eq, notInArray, sql } from "drizzle-orm";

import type { Logger } from "../agent-step.js";

export class WorkspaceCommandError extends Error {
  override readonly name = "WorkspaceCommandError";
  constructor(
    readonly code: "not_found" | "conflict" | "workspace_unavailable",
    message: string,
  ) {
    super(message);
  }
}

export interface WorkspaceContext {
  actor: Actor;
  correlationId: string;
}

export interface WorkspaceServiceConfig {
  limits: WorkspaceResourceLimits;
  /** Image recorded on the workspace row (the provider's configured image). */
  image: string;
}

function workspaceFailure(message: string): AgentRunError {
  return { failureClass: "workspace_error", code: "provisioning_failed", message, retryable: true };
}

export function toWorkspaceDto(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    projectId: row.projectId,
    provider: row.provider,
    externalId: row.externalId,
    status: row.status,
    image: row.image,
    networkPolicy: "none",
    resourceLimits: row.resourceLimits,
    lastError: row.lastError
      ? {
          failureClass: row.lastError.failureClass as AgentRunError["failureClass"],
          code: row.lastError.code,
          message: row.lastError.message,
          retryable: row.lastError.retryable,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    destroyedAt: row.destroyedAt?.toISOString() ?? null,
  };
}

/**
 * Workspace lifecycle (Phase 5, ADR-009): one live workspace per project, provisioned on demand,
 * recorded and audited. Containers are disposable; workspace files persist on the host so
 * interrupted work survives restarts and container removal.
 */
export class WorkspaceService {
  constructor(
    private readonly db: AtlasDatabase,
    readonly provider: WorkspaceProvider,
    private readonly config: WorkspaceServiceConfig,
    private readonly logger?: Logger,
  ) {}

  /** Return the project's live workspace with a running container, creating it if needed. */
  async ensureForProject(projectId: string, ctx: WorkspaceContext): Promise<WorkspaceRow> {
    const row = await this.claimRow(projectId, ctx);
    if (row.status === "ready" && row.image === this.config.image) {
      const status = await this.provider.getStatus(row.id);
      if (status.state === "running") return row;
    }
    return this.provision(row, ctx);
  }

  async get(id: string): Promise<WorkspaceRow | null> {
    return getWorkspace(this.db, id);
  }

  async list(projectId: string): Promise<Workspace[]> {
    return (await listWorkspaces(this.db, projectId)).map(toWorkspaceDto);
  }

  async detail(id: string): Promise<WorkspaceDetail | null> {
    const row = await getWorkspace(this.db, id);
    if (!row) return null;
    const runtime =
      row.status === "destroyed" || row.status === "failed"
        ? { state: "missing" as const, diskUsageBytes: null }
        : await this.provider.getStatus(id, { measureDisk: true });
    return { ...toWorkspaceDto(row), runtime };
  }

  /**
   * Remove the workspace container. Files are kept on the host; deleting them is a separate
   * destructive operation that requires human approval (PROJECT.md §9) and is not offered here.
   */
  async destroy(id: string, ctx: WorkspaceContext): Promise<Workspace> {
    const claimed = await this.db.transaction(async (tx) => {
      const current = await getWorkspaceForUpdate(tx, id);
      if (!current) throw new WorkspaceCommandError("not_found", "Workspace not found");
      if (current.status === "destroyed") return { current, alreadyDestroyed: true };
      const [active] = await tx
        .select({ id: schema.agentRuns.id })
        .from(schema.agentRuns)
        .where(
          and(
            notInArray(schema.agentRuns.status, [...TERMINAL_AGENT_STATUSES]),
            sql`${schema.agentRuns.input}->>'workspaceId' = ${id}`,
          ),
        )
        .limit(1);
      if (active) {
        throw new WorkspaceCommandError(
          "conflict",
          "An agent run is using this workspace; cancel it first",
        );
      }
      return { current, alreadyDestroyed: false };
    });
    const { current: row, alreadyDestroyed } = claimed;
    if (alreadyDestroyed) return toWorkspaceDto(row);

    await this.provider.destroy(id);
    const updated = await this.db.transaction(async (tx) => {
      const result = await updateWorkspace(tx, id, [...LIVE_WORKSPACE_STATUS_LIST, "failed"], {
        status: "destroyed",
        destroyedAt: new Date(),
      });
      await recordAudit(tx, {
        projectId: row.projectId,
        actor: ctx.actor,
        action: "workspace.destroyed",
        targetType: "workspace",
        targetId: id,
        metadata: { provider: row.provider, filesRetained: true },
        correlationId: ctx.correlationId,
      });
      return result;
    });
    return toWorkspaceDto(updated ?? row);
  }

  /**
   * After a restart: mark `ready` workspaces whose container is gone or stopped as `stopped`
   * (recreated on next use), and fail workspaces stuck in `provisioning`.
   */
  async reconcile(): Promise<string[]> {
    const changed: string[] = [];
    for (const row of await listWorkspacesByStatus(this.db, ["ready", "provisioning"])) {
      const status = await this.provider.getStatus(row.id).catch(() => null);
      if (row.status === "ready" && status?.state !== "running") {
        if (await updateWorkspace(this.db, row.id, ["ready"], { status: "stopped" }))
          changed.push(row.id);
      } else if (row.status === "provisioning" && status?.state !== "running") {
        const patch = {
          status: "stopped" as const,
          lastError: workspaceFailure("Provisioning was interrupted"),
        };
        if (await updateWorkspace(this.db, row.id, ["provisioning"], patch)) changed.push(row.id);
      }
    }
    return changed;
  }

  session(row: WorkspaceRow, root: string): WorkspaceSession {
    return new WorkspaceSession(this.provider, row.id, root, {
      maxCommandSeconds: row.resourceLimits.maxCommandSeconds,
      maxOutputBytes: row.resourceLimits.maxOutputBytes,
      diskLimitMb: row.resourceLimits.diskLimitMb,
      maxReadBytes: DEFAULT_MAX_READ_BYTES,
      maxWriteBytes: DEFAULT_MAX_WRITE_BYTES,
    });
  }

  /** Find or insert the project's live workspace row (serialised by the project lock). */
  private async claimRow(projectId: string, ctx: WorkspaceContext): Promise<WorkspaceRow> {
    try {
      return await this.db.transaction(async (tx) => {
        await lockProject(tx, projectId);
        const [project] = await tx
          .select({ status: schema.projects.status })
          .from(schema.projects)
          .where(eq(schema.projects.id, projectId));
        if (!project) throw new WorkspaceCommandError("not_found", "Project not found");
        if (project.status === "archived") {
          throw new WorkspaceCommandError("conflict", "Archived projects cannot get a workspace");
        }
        const existing = await getLiveWorkspace(tx, projectId);
        if (existing) return existing;
        const row = await insertWorkspace(tx, {
          projectId,
          provider: this.provider.name,
          rootPath: "",
          status: "provisioning",
          image: this.config.image,
          networkPolicy: "none",
          resourceLimits: this.config.limits,
        });
        // The host directory is named after the workspace id.
        const [named] = await tx
          .update(schema.workspaces)
          .set({ rootPath: row.id })
          .where(eq(schema.workspaces.id, row.id))
          .returning();
        await recordAudit(tx, {
          projectId,
          actor: ctx.actor,
          action: "workspace.created",
          targetType: "workspace",
          targetId: row.id,
          metadata: {
            provider: row.provider,
            image: row.image,
            networkPolicy: "none",
            limits: row.resourceLimits,
          },
          correlationId: ctx.correlationId,
        });
        return named ?? row;
      });
    } catch (error) {
      if (getPgErrorDetails(error)?.code === PG_ERROR_CODES.uniqueViolation) {
        const existing = await getLiveWorkspace(this.db, projectId);
        if (existing) return existing;
      }
      throw error;
    }
  }

  private async provision(row: WorkspaceRow, ctx: WorkspaceContext): Promise<WorkspaceRow> {
    try {
      const provisioned = await this.provider.create({
        workspaceId: row.id,
        projectId: row.projectId,
        limits: row.resourceLimits,
      });
      const ready = await updateWorkspace(this.db, row.id, LIVE_WORKSPACE_STATUS_LIST, {
        status: "ready",
        externalId: provisioned.externalId,
        image: provisioned.image,
        lastError: null,
      });
      if (!ready)
        throw new WorkspaceCommandError("conflict", "The workspace was destroyed while starting");
      if (row.status !== "ready") {
        await recordAudit(this.db, {
          projectId: row.projectId,
          actor: ctx.actor,
          action: "workspace.started",
          targetType: "workspace",
          targetId: row.id,
          metadata: {
            externalId: provisioned.externalId,
            image: provisioned.image,
            previousStatus: row.status,
          },
          correlationId: ctx.correlationId,
        });
      }
      return ready;
    } catch (error) {
      if (error instanceof WorkspaceCommandError) throw error;
      const message =
        error instanceof WorkspaceError ? error.message : "The workspace could not be started";
      this.logger?.error({ err: error, workspaceId: row.id }, "workspace provisioning failed");
      // A brand-new workspace that never started is failed; an existing one keeps its files and
      // is marked stopped so it can be retried.
      await updateWorkspace(this.db, row.id, LIVE_WORKSPACE_STATUS_LIST, {
        status: row.status === "provisioning" ? "failed" : "stopped",
        lastError: workspaceFailure(message),
      });
      throw new WorkspaceCommandError("workspace_unavailable", message);
    }
  }
}
