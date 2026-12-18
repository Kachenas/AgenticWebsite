export {
  createDatabase,
  type AtlasDatabase,
  type AtlasSchema,
  type CreateDatabaseOptions,
  type DatabaseHandle,
  type DbExecutor,
} from "./client.js";
export { MIGRATIONS_FOLDER, runMigrations } from "./migrate.js";
export * as schema from "./schema/index.js";
export {
  listAuditForTarget,
  recordAudit,
  type Actor,
  type AuditEntry,
  type AuditLogRecord,
} from "./repositories/audit-logs.js";
export {
  createProjectRepository,
  type MutationContext,
  type ProjectRepository,
} from "./repositories/projects.js";
export { PG_ERROR_CODES, getPgErrorDetails, type PgErrorDetails } from "./errors.js";
