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
    filesPurgedAt: row.filesPurgedAt?.toISOString() ?? null,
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
    const claimed = await this.claimRow(projectId, ctx);
    if (await this.isRunning(claimed)) return claimed;
    // Concurrent requests (in this process or another) must not start the same container twice:
    // provisioning is serialised per workspace by a transaction-scoped advisory lock.
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`workspace:${claimed.id}`}, 0))`,
      );
      const row = (await getWorkspace(this.db, claimed.id)) ?? claimed;
      if (await this.isRunning(row)) return row;
      return this.provision(row, ctx);
    });
  }

  private async isRunning(row: WorkspaceRow): Promise<boolean> {
    if (row.status !== "ready" || row.image !== this.config.image) return false;
    return (await this.provider.getStatus(row.id)).state === "running";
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
   * Delete a destroyed workspace's files (Phase 11). Irreversible, so it needs the owner, a typed
   * confirmation (the workspace id), no active run or delivery, and the container already removed.
   * The request and the result are both audited; the row and its history are kept.
   */
  async purge(id: string, confirm: string, ctx: WorkspaceContext): Promise<Workspace> {
    if (confirm !== id) {
      throw new WorkspaceCommandError("conflict", "Confirmation does not match the workspace id");
    }
    const row = await this.db.transaction(async (tx) => {
      const current = await getWorkspaceForUpdate(tx, id);
      if (!current) throw new WorkspaceCommandError("not_found", "Workspace not found");
      if (current.filesPurgedAt) return { current, already: true };
      if (current.status !== "destroyed" && current.status !== "failed") {
        throw new WorkspaceCommandError(
          "conflict",
          "Destroy the workspace container first; files are deleted only afterwards",
        );
      }
      const [building] = await tx
        .select({ id: schema.deliveries.id })
        .from(schema.deliveries)
        .where(and(eq(schema.deliveries.workspaceId, id), eq(schema.deliveries.status, "building")))
        .limit(1);
      if (building) {
        throw new WorkspaceCommandError(
          "conflict",
          "A delivery is being built from this workspace",
        );
      }
      await recordAudit(tx, {
        projectId: current.projectId,
        actor: ctx.actor,
        action: "workspace.purge_requested",
        targetType: "workspace",
        targetId: id,
        metadata: { status: current.status, rootPath: current.rootPath },
        correlationId: ctx.correlationId,
      });
      return { current, already: false };
    });
    if (row.already) return toWorkspaceDto(row.current);

    let removed: boolean;
    try {
      removed = await this.provider.purgeFiles(id);
    } catch (error) {
      await recordAudit(this.db, {
        projectId: row.current.projectId,
        actor: ctx.actor,
        action: "workspace.purge_failed",
        targetType: "workspace",
        targetId: id,
        metadata: { message: error instanceof Error ? error.message : "unknown" },
        correlationId: ctx.correlationId,
      });
      throw new WorkspaceCommandError(
        "workspace_unavailable",
        error instanceof WorkspaceError
          ? error.message
          : "The workspace files could not be deleted",
      );
    }
    const updated = await this.db.transaction(async (tx) => {
      const [next] = await tx
        .update(schema.workspaces)
        .set({ filesPurgedAt: new Date() })
        .where(eq(schema.workspaces.id, id))
        .returning();
      await recordAudit(tx, {
        projectId: row.current.projectId,
        actor: ctx.actor,
        action: "workspace.purged",
        targetType: "workspace",
        targetId: id,
        metadata: { filesFound: removed },
        correlationId: ctx.correlationId,
      });
      return next;
    });
    this.logger?.info({ workspaceId: id, filesFound: removed }, "workspace files purged");
    return toWorkspaceDto(updated ?? row.current);
  }

  /**
   * Remove containers Atlas already recorded as destroyed or failed (for example left behind by a
   * crash between removing the container and updating the row). Containers with no record are
   * reported, never removed: they may belong to another Atlas database on this machine.
   */
  async cleanupOrphans(): Promise<{ removed: string[]; unknown: string[] }> {
    const removed: string[] = [];
    const unknown: string[] = [];
    for (const id of await this.provider.listManaged()) {
      const row = await getWorkspace(this.db, id);
      if (!row) {
        unknown.push(id);
        continue;
      }
      if (row.status !== "destroyed" && row.status !== "failed") continue;
      await this.provider.destroy(id);
      await recordAudit(this.db, {
        projectId: row.projectId,
        actor: { type: "system", id: "workspace-reconciler" },
        action: "workspace.orphan_removed",
        targetType: "workspace",
        targetId: id,
        metadata: { status: row.status },
        correlationId: `reconcile-${id}`,
      });
      removed.push(id);
    }
    return { removed, unknown };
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
