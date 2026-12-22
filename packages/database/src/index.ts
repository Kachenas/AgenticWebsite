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
export { upsertAgent, type AgentDefinitionRecord } from "./repositories/agents.js";
export {
  createAgentRun,
  failInterruptedRuns,
  getAgentRun,
  getAgentRunsByIds,
  latestAgentRun,
  listAgentRunsForAgent,
  listAgentRunsForProject,
  transitionAgentRun,
  type AgentRunRecord,
  type AgentRunRow,
  type CreateAgentRunInput,
  type TransitionPatch,
} from "./repositories/agent-runs.js";
export {
  createDocument,
  getDocument,
  getDocumentsByIds,
  listDocuments,
  listDocumentsForRuns,
  nextDocumentVersion,
  type CreateDocumentInput,
  type DocumentRow,
} from "./repositories/documents.js";
export {
  EMPTY_USAGE,
  projectSpendUsd,
  recordModelUsage,
  usageTotalsForRuns,
  type ModelUsageInsert,
  type RunUsageTotals,
} from "./repositories/model-usage.js";
export { lockProject, setProjectStatus } from "./repositories/projects.js";
export type { AgentRunErrorJson } from "./schema/index.js";
export { listStepAttempts } from "./repositories/agent-runs.js";
export {
  ACTIVE_WORKFLOW_STATUS_LIST,
  createWorkflowRun,
  decideApproval,
  ensurePendingApproval,
  getApproval,
  getPendingApprovalForWorkflow,
  getWorkflowRun,
  listAllApprovals,
  listApprovals,
  listWorkflowEvents,
  listWorkflowRuns,
  listWorkflowRunsByStatus,
  recordWorkflowEvent,
  updateWorkflowRun,
  type ApprovalRow,
  type CreateApprovalInput,
  type CreateWorkflowRunInput,
  type WorkflowEventInput,
  type WorkflowEventRow,
  type WorkflowRunPatch,
  type WorkflowRunRow,
} from "./repositories/workflows.js";
export {
  agentIdsByKey,
  deleteDependency,
  getTask,
  getTasksByIds,
  insertDependencies,
  insertTasks,
  listDependenciesFor,
  listProjectDependencies,
  listTaskEvents,
  listTasks,
  listTasksForSource,
  recordTaskEvents,
  updateTask,
  type TaskEdge,
  type TaskEventInput,
  type TaskEventRow,
  type TaskInsert,
  type TaskPatch,
  type TaskRecord,
  type TaskRow,
} from "./repositories/tasks.js";
export {
  LIVE_WORKSPACE_STATUS_LIST,
  countToolCalls,
  getLiveWorkspace,
  getWorkspace,
  getWorkspaceForUpdate,
  insertWorkspace,
  listToolCalls,
  listWorkspaces,
  listWorkspacesByStatus,
  recordToolCall,
  updateWorkspace,
  type ToolCallInsert,
  type ToolCallRow,
  type WorkspaceInsert,
  type WorkspacePatch,
  type WorkspaceRow,
} from "./repositories/workspaces.js";
export {
  getActiveQaLoop,
  getArtifact,
  getDefect,
  getDefectByTask,
  getQaLoop,
  insertArtifacts,
  insertDefect,
  insertQaLoop,
  listArtifacts,
  listDefects,
  listQaLoops,
  updateDefect,
  updateQaLoop,
  type ArtifactInsert,
  type ArtifactRow,
  type DefectInsert,
  type DefectPatch,
  type DefectRow,
  type QaLoopPatch,
  type QaLoopRow,
} from "./repositories/qa.js";
export {
  listProjectEvents,
  listStreamEventsAfter,
  maxEventSequences,
} from "./repositories/events.js";
