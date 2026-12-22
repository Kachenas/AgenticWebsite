import { findDependencyCycle, type AgentRegistry } from "@atlas/agents";
import {
  TASK_TRANSITIONS,
  agentTaskInputSchema,
  completionEvidenceSchema,
  type AgentRoleKey,
  type AgentTaskInput,
  type CompletionEvidence,
  type ContextRef,
  type Task,
  type TaskEvent,
  type TaskStatus,
  type TaskTransitionInput,
} from "@atlas/contracts";
import {
  agentIdsByKey,
  deleteDependency,
  getDocument,
  getTask,
  getTasksByIds,
  insertDependencies,
  insertTasks,
  listDependenciesFor,
  listProjectDependencies,
  listTaskEvents,
  listTasks,
  listTasksForSource,
  lockProject,
  recordAudit,
  recordTaskEvents,
  updateTask,
  schema,
  type Actor,
  type AtlasDatabase,
  type DbExecutor,
  type TaskEdge,
  type TaskEventInput,
  type TaskRecord,
  type TaskRow,
} from "@atlas/database";
import { eq, inArray } from "drizzle-orm";

import {
  projectPlanContentSchema,
  requirementsContentSchema,
  type DocumentStore,
} from "../documents.js";
import { cycleIfAdded } from "./dag.js";

/** Client-facing task command failure; the API maps `code` to an HTTP status. */
export class TaskCommandError extends Error {
  override readonly name = "TaskCommandError";
  constructor(
    readonly code: "not_found" | "conflict" | "validation_error",
    message: string,
    readonly issues?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

export interface TaskContext {
  actor: Actor;
  correlationId: string;
}

const SYSTEM: Actor = { type: "system", id: "orchestrator" };

/** Statuses in which a task's dependencies may still be edited. */
const NOT_STARTED: readonly TaskStatus[] = ["pending", "ready", "blocked"];

/**
 * Task management and delegation (Phase 4, ADR-008): creation from approved plans, guarded
 * status transitions, assignment, dependency edits with cycle rejection, and handoff building.
 * Every change records a task event and an audit entry in the same transaction.
 */
export class TaskService {
  constructor(
    private readonly db: AtlasDatabase,
    private readonly documents: DocumentStore,
    private readonly registry: AgentRegistry,
  ) {}

  // ---------------------------------------------------------------- creation

  /**
   * Create tasks and dependencies from an approved plan document. Idempotent: if tasks for this
   * plan exist already (e.g. the workflow step was re-executed), they are returned unchanged.
   * Must run inside the caller's transaction.
   */
  async createFromApprovedPlan(
    tx: DbExecutor,
    input: {
      projectId: string;
      workflowRunId: string;
      planDocumentId: string;
      correlationId: string;
    },
  ): Promise<{ created: number; taskIds: string[] }> {
    const existing = await listTasksForSource(tx, input.planDocumentId);
    if (existing.length > 0) return { created: 0, taskIds: existing.map((t) => t.id) };

    const { plan } = await this.documents.readById(
      tx,
      input.planDocumentId,
      projectPlanContentSchema,
    );
    const keys = new Set(plan.tasks.map((t) => t.id));
    if (keys.size !== plan.tasks.length) throw new Error("approved plan has duplicate task ids");
    for (const task of plan.tasks) {
      const unknown = task.dependsOn.filter((d) => !keys.has(d));
      if (unknown.length > 0 || task.dependsOn.includes(task.id)) {
        throw new Error(`approved plan task ${task.id} has invalid dependencies`);
      }
      if (task.acceptanceCriteria.length === 0) {
        throw new Error(`approved plan task ${task.id} has no acceptance criteria`);
      }
    }
    const cycle = findDependencyCycle(plan.tasks);
    if (cycle.length > 0)
      throw new Error(`approved plan has a dependency cycle: ${cycle.join(", ")}`);

    const agents = await agentIdsByKey(tx);
    const rows = plan.tasks.map((task, index) => {
      const owner = agents.get(task.suggestedRole);
      if (!owner) throw new Error(`no registered agent for role ${task.suggestedRole}`);
      return {
        projectId: input.projectId,
        workflowRunId: input.workflowRunId,
        sourceDocumentId: input.planDocumentId,
        planKey: task.id,
        milestoneKey: task.milestoneId,
        title: task.title,
        description: task.description,
        status: task.dependsOn.length === 0 ? ("ready" as const) : ("pending" as const),
        priority: index,
        acceptanceCriteria: task.acceptanceCriteria,
        assignedAgentId: owner.id,
      };
    });
    const inserted = await insertTasks(tx, rows);
    const idByKey = new Map(inserted.map((t) => [t.planKey ?? "", t.id]));
    const edges: TaskEdge[] = plan.tasks.flatMap((task) =>
      task.dependsOn.map((dep) => ({
        taskId: idByKey.get(task.id) ?? "",
        dependsOnTaskId: idByKey.get(dep) ?? "",
      })),
    );
    await insertDependencies(tx, edges);
    await recordTaskEvents(
      tx,
      inserted.map((t) => ({
        projectId: t.projectId,
        taskId: t.id,
        eventType: "task.created",
        payload: {
          planKey: t.planKey,
          status: t.status,
          ownerKey: plan.tasks.find((p) => p.id === t.planKey)?.suggestedRole ?? null,
          sourceDocumentId: input.planDocumentId,
        },
        actor: SYSTEM,
        correlationId: input.correlationId,
      })),
    );
    await recordAudit(tx, {
      projectId: input.projectId,
      actor: SYSTEM,
      action: "tasks.created",
      targetType: "document",
      targetId: input.planDocumentId,
      metadata: { count: inserted.length, workflowRunId: input.workflowRunId },
      correlationId: input.correlationId,
    });
    return { created: inserted.length, taskIds: inserted.map((t) => t.id) };
  }

  // ---------------------------------------------------------------- commands

  async transition(taskId: string, input: TaskTransitionInput, ctx: TaskContext): Promise<Task> {
    await this.db.transaction(async (tx) => {
      const task = await this.requireTaskLocked(tx, taskId);
      const from = task.status;
      const to = input.to;
      if (!TASK_TRANSITIONS[from].includes(to)) {
        throw new TaskCommandError("conflict", `Cannot move a task from ${from} to ${to}`);
      }

      if (to === "ready" || to === "in_progress") {
        const waiting = await this.incompleteDependencies(tx, taskId);
        if (waiting.length > 0) {
          throw new TaskCommandError(
            "conflict",
            `Dependencies are not completed: ${waiting.map((t) => t.planKey ?? t.id).join(", ")}`,
          );
        }
      }

      let evidence: CompletionEvidence | null = null;
      if (to === "completed") evidence = this.checkEvidence(task, input.evidence);

      const now = new Date();
      const updated = await updateTask(tx, taskId, [from], {
        status: to,
        ...(to === "in_progress" && !task.startedAt ? { startedAt: now } : {}),
        ...(to === "completed" ? { completedAt: now, completionEvidence: evidence } : {}),
      });
      if (!updated) throw new TaskCommandError("conflict", "The task changed; try again");

      const events: TaskEventInput[] = [
        {
          projectId: task.projectId,
          taskId,
          eventType: "task.status_changed",
          payload: { from, to, reason: input.reason ?? null },
          actor: ctx.actor,
          correlationId: ctx.correlationId,
        },
      ];
      if (to === "completed")
        events.push(...(await this.promoteDependents(tx, taskId, ctx.correlationId)));
      await recordTaskEvents(tx, events);
      await recordAudit(tx, {
        projectId: task.projectId,
        actor: ctx.actor,
        action: "task.status_changed",
        targetType: "task",
        targetId: taskId,
        metadata: { from, to, reason: input.reason ?? null },
        correlationId: ctx.correlationId,
      });
    });
    return this.requireTaskDto(taskId);
  }

  async assign(taskId: string, agentKey: AgentRoleKey, ctx: TaskContext): Promise<Task> {
    await this.db.transaction(async (tx) => {
      const task = await this.requireTaskLocked(tx, taskId);
      if (task.status === "completed" || task.status === "cancelled") {
        throw new TaskCommandError("conflict", `Cannot reassign a ${task.status} task`);
      }
      const agent = (await agentIdsByKey(tx)).get(agentKey);
      if (!agent?.enabled)
        throw new TaskCommandError("validation_error", `Agent ${agentKey} is not available`);
      if (task.assignedAgentId === agent.id) return;

      await updateTask(tx, taskId, [task.status], { assignedAgentId: agent.id });
      await recordTaskEvents(tx, [
        {
          projectId: task.projectId,
          taskId,
          eventType: "task.assigned",
          payload: { from: task.ownerKey, to: agentKey },
          actor: ctx.actor,
          correlationId: ctx.correlationId,
        },
      ]);
      await recordAudit(tx, {
        projectId: task.projectId,
        actor: ctx.actor,
        action: "task.assigned",
        targetType: "task",
        targetId: taskId,
        metadata: { from: task.ownerKey, to: agentKey },
        correlationId: ctx.correlationId,
      });
    });
    return this.requireTaskDto(taskId);
  }

  async addDependency(taskId: string, dependsOnTaskId: string, ctx: TaskContext): Promise<Task> {
    await this.db.transaction(async (tx) => {
      const task = await this.requireTask(tx, taskId);
      // Serialise dependency edits per project so concurrent edits cannot form a cycle.
      await lockProject(tx, task.projectId);
      const locked = await this.requireTaskLocked(tx, taskId);
      const dependency = await getTask(tx, dependsOnTaskId);
      if (dependency?.projectId !== locked.projectId) {
        throw new TaskCommandError(
          "validation_error",
          "Dependency must be a task in the same project",
        );
      }
      if (!NOT_STARTED.includes(locked.status)) {
        throw new TaskCommandError(
          "conflict",
          `Cannot add dependencies to a ${locked.status} task`,
        );
      }
      const edges = await listProjectDependencies(tx, locked.projectId);
      if (edges.some((e) => e.taskId === taskId && e.dependsOnTaskId === dependsOnTaskId)) {
        throw new TaskCommandError("conflict", "Dependency already exists");
      }
      const cycle = cycleIfAdded(edges, { taskId, dependsOnTaskId });
      if (cycle) {
        const keys = await this.keysFor(tx, cycle);
        throw new TaskCommandError(
          "validation_error",
          `Dependency would create a cycle: ${keys.join(" → ")}`,
          [{ path: "body.dependsOnTaskId", message: "creates a dependency cycle" }],
        );
      }

      await insertDependencies(tx, [{ taskId, dependsOnTaskId }]);
      const events: TaskEventInput[] = [
        {
          projectId: locked.projectId,
          taskId,
          eventType: "task.dependency_added",
          payload: { dependsOnTaskId, dependsOnKey: dependency.planKey },
          actor: ctx.actor,
          correlationId: ctx.correlationId,
        },
      ];
      if (locked.status === "ready" && dependency.status !== "completed") {
        await updateTask(tx, taskId, ["ready"], { status: "pending" });
        events.push({
          projectId: locked.projectId,
          taskId,
          eventType: "task.status_changed",
          payload: { from: "ready", to: "pending", reason: "new incomplete dependency" },
          actor: SYSTEM,
          correlationId: ctx.correlationId,
        });
      }
      await recordTaskEvents(tx, events);
      await recordAudit(tx, {
        projectId: locked.projectId,
        actor: ctx.actor,
        action: "task.dependency_added",
        targetType: "task",
        targetId: taskId,
        metadata: { dependsOnTaskId },
        correlationId: ctx.correlationId,
      });
    });
    return this.requireTaskDto(taskId);
  }

  async removeDependency(taskId: string, dependsOnTaskId: string, ctx: TaskContext): Promise<Task> {
    await this.db.transaction(async (tx) => {
      const task = await this.requireTask(tx, taskId);
      await lockProject(tx, task.projectId);
      const locked = await this.requireTaskLocked(tx, taskId);
      if (!NOT_STARTED.includes(locked.status)) {
        throw new TaskCommandError(
          "conflict",
          `Cannot change dependencies of a ${locked.status} task`,
        );
      }
      if (!(await deleteDependency(tx, { taskId, dependsOnTaskId }))) {
        throw new TaskCommandError("not_found", "Dependency not found");
      }
      const events: TaskEventInput[] = [
        {
          projectId: locked.projectId,
          taskId,
          eventType: "task.dependency_removed",
          payload: { dependsOnTaskId },
          actor: ctx.actor,
          correlationId: ctx.correlationId,
        },
      ];
      if (
        locked.status === "pending" &&
        (await this.incompleteDependencies(tx, taskId)).length === 0
      ) {
        await updateTask(tx, taskId, ["pending"], { status: "ready" });
        events.push({
          projectId: locked.projectId,
          taskId,
          eventType: "task.status_changed",
          payload: { from: "pending", to: "ready", reason: "all dependencies completed" },
          actor: SYSTEM,
          correlationId: ctx.correlationId,
        });
      }
      await recordTaskEvents(tx, events);
      await recordAudit(tx, {
        projectId: locked.projectId,
        actor: ctx.actor,
        action: "task.dependency_removed",
        targetType: "task",
        targetId: taskId,
        metadata: { dependsOnTaskId },
        correlationId: ctx.correlationId,
      });
    });
    return this.requireTaskDto(taskId);
  }

  // ---------------------------------------------------------------- handoff

  /**
   * Build the structured handoff for a task's owner (AGENTS.md §6). Only relevant context is
   * referenced: the approved requirements and plan, and the outputs of the task's own direct
   * dependencies. The brief, clarification history, and unrelated tasks are excluded.
   */
  async buildHandoff(taskId: string, correlationId: string): Promise<AgentTaskInput> {
    const task = await this.requireTask(this.db, taskId);
    if (!task.ownerKey) throw new TaskCommandError("conflict", "Task has no owner");
    const definition = this.registry.get(task.ownerKey as AgentRoleKey);

    const contextRefs: ContextRef[] = [];
    const constraints: string[] = [
      "Work only within the approved plan; scope changes require a human-approved change request.",
      definition.canModifySource
        ? "Modify source only inside the assigned workspace."
        : "Do not modify application source code.",
    ];

    // A defect task is a fix of its parent: it inherits the parent's requirements and plan and
    // receives the structured defect report and its evidence (ADR-010).
    let planSourceId = task.sourceDocumentId;
    if (task.kind === "defect" && task.parentTaskId) {
      const parent = await getTask(this.db, task.parentTaskId);
      planSourceId = parent?.sourceDocumentId ?? null;
      contextRefs.push({
        type: "task",
        idOrPath: task.parentTaskId,
        purpose: `task under test ${parent?.planKey ?? ""}`.trim(),
      });
      const [defect] = await this.db
        .select({ id: schema.defects.id, evidence: schema.defects.evidence })
        .from(schema.defects)
        .where(eq(schema.defects.defectTaskId, task.id))
        .limit(1);
      if (defect) {
        contextRefs.push({ type: "defect", idOrPath: defect.id, purpose: "defect report to fix" });
        const artifactIds = Array.isArray(defect.evidence["artifactIds"])
          ? (defect.evidence["artifactIds"] as unknown[]).filter(
              (a): a is string => typeof a === "string",
            )
          : [];
        for (const id of artifactIds) {
          contextRefs.push({ type: "artifact", idOrPath: id, purpose: "defect evidence" });
        }
      }
      constraints.push(
        "Fix only this defect on the parent task's branch; QA verifies the fix independently.",
      );
    }

    if (planSourceId) {
      const planRow = await getDocument(this.db, planSourceId);
      if (planRow) {
        const plan = projectPlanContentSchema.parse(await this.documents.readJson(planRow));
        contextRefs.push(
          {
            type: "document",
            idOrPath: plan.requirementsDocumentId,
            purpose: "approved requirements",
          },
          { type: "document", idOrPath: planRow.id, purpose: "approved project plan" },
        );
        const requirementsRow = await getDocument(this.db, plan.requirementsDocumentId);
        if (requirementsRow) {
          const { requirements } = requirementsContentSchema.parse(
            await this.documents.readJson(requirementsRow),
          );
          constraints.push(...requirements.exclusions.map((e) => `Out of scope: ${e}`));
        }
      }
    }

    const edges = (await listDependenciesFor(this.db, [taskId])).filter((e) => e.taskId === taskId);
    const dependencies = await getTasksByIds(
      this.db,
      edges.map((e) => e.dependsOnTaskId),
    );
    const artifacts =
      dependencies.length === 0
        ? []
        : await this.db
            .select({ id: schema.artifacts.id, taskId: schema.artifacts.taskId })
            .from(schema.artifacts)
            .where(
              inArray(
                schema.artifacts.taskId,
                dependencies.map((d) => d.id),
              ),
            );
    for (const dep of dependencies.sort((a, b) => a.priority - b.priority)) {
      const label = dep.planKey ?? dep.id;
      contextRefs.push({
        type: "task",
        idOrPath: dep.id,
        purpose: `dependency ${label} (${dep.status})`,
      });
      const evidence = completionEvidenceSchema.safeParse(dep.completionEvidence);
      for (const ref of evidence.success ? evidence.data.deliverableRefs : []) {
        contextRefs.push({ type: "artifact", idOrPath: ref, purpose: `deliverable of ${label}` });
      }
      for (const artifact of artifacts.filter((a) => a.taskId === dep.id)) {
        contextRefs.push({
          type: "artifact",
          idOrPath: artifact.id,
          purpose: `artifact of ${label}`,
        });
      }
    }

    return agentTaskInputSchema.parse({
      projectId: task.projectId,
      taskId: task.id,
      agentRunId: null,
      agentKey: definition.key,
      objective: `${task.title}\n\n${task.description}`.trim(),
      contextRefs,
      constraints,
      acceptanceCriteria: task.acceptanceCriteria,
      outputSchemaId: definition.outputSchemaId,
      permissionScope: {
        allowedTools: definition.allowedTools,
        canModifySource: definition.canModifySource,
        permissionPolicyId: definition.permissionPolicyId,
      },
      timeoutSeconds: definition.limits.timeoutSeconds,
      workspaceId: null,
      correlationId,
    });
  }

  // ---------------------------------------------------------------- queries

  async getTask(taskId: string): Promise<Task | null> {
    const task = await getTask(this.db, taskId);
    if (!task) return null;
    const edges = await listDependenciesFor(this.db, [taskId]);
    return toTaskDto(task, edges);
  }

  async listTasks(projectId: string, status?: TaskStatus): Promise<Task[]> {
    const tasks = await listTasks(this.db, projectId, status);
    const edges = await listProjectDependencies(this.db, projectId);
    return tasks.map((t) => toTaskDto(t, edges));
  }

  async listEvents(taskId: string): Promise<TaskEvent[]> {
    return (await listTaskEvents(this.db, taskId)).map((e) => ({
      id: e.id,
      projectId: e.projectId,
      taskId: e.taskId,
      eventType: e.eventType,
      payload: e.payload,
      actor: { type: e.actorType, id: e.actorId },
      correlationId: e.correlationId,
      occurredAt: e.occurredAt.toISOString(),
    }));
  }

  // ---------------------------------------------------------------- helpers

  private checkEvidence(task: TaskRow, raw: unknown): CompletionEvidence {
    const parsed = completionEvidenceSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TaskCommandError(
        "validation_error",
        "Completing a task requires evidence with a result for each acceptance criterion",
        [{ path: "body.evidence", message: "missing or invalid" }],
      );
    }
    const results = new Map(parsed.data.acceptanceResults.map((r) => [r.criterion.trim(), r]));
    const issues = task.acceptanceCriteria.flatMap((criterion) => {
      const result = results.get(criterion.trim());
      if (!result)
        return [
          { path: "body.evidence.acceptanceResults", message: `no result for "${criterion}"` },
        ];
      if (result.result !== "pass") {
        return [
          {
            path: "body.evidence.acceptanceResults",
            message: `"${criterion}" is ${result.result}`,
          },
        ];
      }
      return [];
    });
    if (issues.length > 0) {
      throw new TaskCommandError(
        "validation_error",
        "Every acceptance criterion must pass with evidence",
        issues,
      );
    }
    return parsed.data;
  }

  private async incompleteDependencies(tx: DbExecutor, taskId: string): Promise<TaskRow[]> {
    const edges = (await listDependenciesFor(tx, [taskId])).filter((e) => e.taskId === taskId);
    const deps = await getTasksByIds(
      tx,
      edges.map((e) => e.dependsOnTaskId),
    );
    return deps.filter((d) => d.status !== "completed");
  }

  /** After a task completes, move each pending dependent whose dependencies are all completed to ready. */
  private async promoteDependents(
    tx: DbExecutor,
    taskId: string,
    correlationId: string,
  ): Promise<TaskEventInput[]> {
    const dependents = (await listDependenciesFor(tx, [taskId])).filter(
      (e) => e.dependsOnTaskId === taskId,
    );
    const events: TaskEventInput[] = [];
    for (const { taskId: dependentId } of dependents) {
      if ((await this.incompleteDependencies(tx, dependentId)).length > 0) continue;
      const updated = await updateTask(tx, dependentId, ["pending"], { status: "ready" });
      if (updated) {
        events.push({
          projectId: updated.after.projectId,
          taskId: dependentId,
          eventType: "task.status_changed",
          payload: { from: "pending", to: "ready", reason: "all dependencies completed" },
          actor: SYSTEM,
          correlationId,
        });
      }
    }
    return events;
  }

  private async keysFor(tx: DbExecutor, ids: string[]): Promise<string[]> {
    const rows = await tx
      .select({ id: schema.tasks.id, planKey: schema.tasks.planKey })
      .from(schema.tasks)
      .where(inArray(schema.tasks.id, [...new Set(ids)]));
    const keys = new Map(rows.map((r) => [r.id, r.planKey ?? r.id]));
    return ids.map((id) => keys.get(id) ?? id);
  }

  private async requireTask(executor: DbExecutor, taskId: string): Promise<TaskRecord> {
    const task = await getTask(executor, taskId);
    if (!task) throw new TaskCommandError("not_found", "Task not found");
    return task;
  }

  private async requireTaskLocked(tx: DbExecutor, taskId: string): Promise<TaskRecord> {
    const task = await getTask(tx, taskId, { forUpdate: true });
    if (!task) throw new TaskCommandError("not_found", "Task not found");
    return task;
  }

  private async requireTaskDto(taskId: string): Promise<Task> {
    const task = await this.getTask(taskId);
    if (!task) throw new TaskCommandError("not_found", "Task not found");
    return task;
  }
}

export function toTaskDto(task: TaskRecord, edges: readonly TaskEdge[]): Task {
  const evidence = task.completionEvidence
    ? completionEvidenceSchema.safeParse(task.completionEvidence)
    : null;
  return {
    id: task.id,
    projectId: task.projectId,
    kind: task.kind,
    parentTaskId: task.parentTaskId,
    workflowRunId: task.workflowRunId,
    sourceDocumentId: task.sourceDocumentId,
    planKey: task.planKey,
    milestoneKey: task.milestoneKey,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    acceptanceCriteria: task.acceptanceCriteria,
    owner:
      task.assignedAgentId && task.ownerKey
        ? { agentId: task.assignedAgentId, agentKey: task.ownerKey }
        : null,
    dependsOn: edges.filter((e) => e.taskId === task.id).map((e) => e.dependsOnTaskId),
    dependents: edges.filter((e) => e.dependsOnTaskId === task.id).map((e) => e.taskId),
    completionEvidence: evidence?.success ? evidence.data : null,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    startedAt: task.startedAt?.toISOString() ?? null,
    completedAt: task.completedAt?.toISOString() ?? null,
  };
}
