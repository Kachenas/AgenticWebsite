import { randomUUID } from "node:crypto";

import { projectSchema } from "@atlas/contracts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PG_ERROR_CODES,
  createProjectRepository,
  getPgErrorDetails,
  listAuditForTarget,
  runMigrations,
  schema,
  type ProjectRepository,
} from "../src/index.js";
import { createTestDatabase, resolveTestAdminUrl, type TestDatabase } from "../src/testing.js";

const actor = { type: "user", id: "local-user" } as const;

async function expectConstraintViolation(
  operation: Promise<unknown>,
  expected: { code: string; constraint: string },
): Promise<void> {
  const error: unknown = await operation.then(
    () => {
      throw new Error("expected a constraint violation");
    },
    (e: unknown) => e,
  );
  expect(getPgErrorDetails(error)).toEqual(expected);
}

let testDb: TestDatabase;
let projects: ProjectRepository;

beforeAll(async () => {
  testDb = await createTestDatabase(resolveTestAdminUrl());
  projects = createProjectRepository(testDb.db);
});

afterAll(async () => {
  await testDb.destroy();
});

describe("migrations", () => {
  it("create all tables on a clean database", async () => {
    const result = await testDb.db.execute<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
    );
    expect(result.rows.map((r) => r.table_name)).toEqual([
      "agent_events",
      "agent_runs",
      "agents",
      "approvals",
      "artifacts",
      "audit_logs",
      "component_heartbeats",
      "defects",
      "deliveries",
      "documents",
      "evaluation_results",
      "evaluation_runs",
      "model_usage",
      "projects",
      "qa_loops",
      "task_dependencies",
      "task_events",
      "tasks",
      "tool_calls",
      "trace_spans",
      "workers",
      "workflow_events",
      "workflow_runs",
      "workspaces",
    ]);
  });

  it("are idempotent when re-applied", async () => {
    await expect(runMigrations(testDb.db)).resolves.toBeUndefined();
  });
});

describe("workspace constraints (ADR-009)", () => {
  const limits = {
    cpus: 1,
    memoryMb: 512,
    pidsLimit: 64,
    tmpfsMb: 64,
    diskLimitMb: 256,
    maxCommandSeconds: 30,
    maxOutputBytes: 4_096,
  };
  const row = (projectId: string, status: "ready" | "destroyed" = "ready") => ({
    projectId,
    provider: "local-docker",
    rootPath: randomUUID(),
    status,
    image: "atlas-workspace:test",
    resourceLimits: limits,
  });

  it("allows one live workspace per project but any number of destroyed ones", async () => {
    const project = await projects.create({ name: "Workspaces" }, { actor, correlationId: "c" });
    await testDb.db.insert(schema.workspaces).values(row(project.id));
    await expectConstraintViolation(testDb.db.insert(schema.workspaces).values(row(project.id)), {
      code: PG_ERROR_CODES.uniqueViolation,
      constraint: "workspaces_one_live_per_project_idx",
    });
    await testDb.db.insert(schema.workspaces).values(row(project.id, "destroyed"));
    await testDb.db.insert(schema.workspaces).values(row(project.id, "destroyed"));
  });

  it("only accepts the no-network policy", async () => {
    const project = await projects.create({ name: "Network" }, { actor, correlationId: "c" });
    await expectConstraintViolation(
      testDb.db.insert(schema.workspaces).values({ ...row(project.id), networkPolicy: "open" }),
      { code: PG_ERROR_CODES.checkViolation, constraint: "workspaces_network_policy_check" },
    );
  });
});

describe("project repository", () => {
  it("creates and retrieves a project", async () => {
    const created = await projects.create(
      { name: "Boutique hotel", description: "Marketing site" },
      { actor, correlationId: "corr-1" },
    );

    expect(projectSchema.parse(created)).toEqual(created);
    expect(created.status).toBe("draft");
    expect(created.description).toBe("Marketing site");

    await expect(projects.getById(created.id)).resolves.toEqual(created);
  });

  it("stores a missing description as null", async () => {
    const created = await projects.create(
      { name: "No description" },
      { actor, correlationId: "c" },
    );
    expect(created.description).toBeNull();
  });

  it("returns null for an unknown id", async () => {
    await expect(projects.getById(randomUUID())).resolves.toBeNull();
  });

  it("writes a project.created audit record with the correlation id", async () => {
    const created = await projects.create(
      { name: "Audited" },
      { actor, correlationId: "corr-audit" },
    );

    const audit = await listAuditForTarget(testDb.db, {
      targetType: "project",
      targetId: created.id,
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      projectId: created.id,
      action: "project.created",
      actor,
      correlationId: "corr-audit",
      metadata: { name: "Audited" },
    });
  });

  it("rolls back the project if the audit write fails", async () => {
    const name = `rollback-${randomUUID()}`;
    const badActor = { type: "robot" as unknown as "user", id: "x" };

    await expectConstraintViolation(
      projects.create({ name }, { actor: badActor, correlationId: "c" }),
      {
        code: PG_ERROR_CODES.checkViolation,
        constraint: "audit_logs_actor_type_check",
      },
    );

    const rows = await testDb.db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.name, name));
    expect(rows).toHaveLength(0);
  });

  it("lists newest first and honours the limit", async () => {
    const a = await projects.create({ name: "list-a" }, { actor, correlationId: "c" });
    const b = await projects.create({ name: "list-b" }, { actor, correlationId: "c" });

    const listed = await projects.list({ limit: 2 });
    expect(listed).toHaveLength(2);
    expect(listed.map((p) => p.id)).toEqual([b.id, a.id]);
  });
});

describe("database constraints", () => {
  it("reject an invalid project status", async () => {
    await expectConstraintViolation(
      testDb.db.execute(sql`insert into projects (name, status) values ('bad', 'deleted')`),
      { code: PG_ERROR_CODES.checkViolation, constraint: "projects_status_check" },
    );
  });

  it("prevent deleting a project that has audit history", async () => {
    const created = await projects.create({ name: "keep history" }, { actor, correlationId: "c" });
    await expectConstraintViolation(
      testDb.db.delete(schema.projects).where(eq(schema.projects.id, created.id)),
      {
        code: PG_ERROR_CODES.foreignKeyViolation,
        constraint: "audit_logs_project_id_projects_id_fk",
      },
    );
  });

  it("reject a task that is its own parent", async () => {
    const project = await projects.create({ name: "tasks" }, { actor, correlationId: "c" });
    const taskId = randomUUID();
    await expectConstraintViolation(
      testDb.db.insert(schema.tasks).values({
        id: taskId,
        projectId: project.id,
        parentTaskId: taskId,
        title: "self",
      }),
      { code: PG_ERROR_CODES.checkViolation, constraint: "tasks_not_own_parent_check" },
    );
  });

  it("enforce a unique agent key", async () => {
    const agent = { key: "project-manager", name: "PM", role: "pm", instructionsVersion: "1" };
    await testDb.db.insert(schema.agents).values(agent);
    await expectConstraintViolation(testDb.db.insert(schema.agents).values(agent), {
      code: PG_ERROR_CODES.uniqueViolation,
      constraint: "agents_key_unique",
    });
  });
});
