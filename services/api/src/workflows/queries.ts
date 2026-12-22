import type {
  AtlasEvent,
  AgentRun,
  Approval,
  ApprovalStatus,
  DocumentMetadata,
  DocumentType,
  DocumentWithContent,
  WorkflowEvent,
  WorkflowRun,
} from "@atlas/contracts";
import {
  getAgentRun,
  getApproval,
  getDocument,
  getWorkflowRun,
  listAgentRunsForAgent,
  listAgentRunsForProject,
  listAllApprovals,
  listApprovals,
  listProjectEvents,
  listDocuments,
  listWorkflowEvents,
  listWorkflowRuns,
  type AtlasDatabase,
} from "@atlas/database";
import {
  toAgentRunDtos,
  toApprovalDto,
  toDocumentMetadata,
  toWorkflowDto,
  toWorkflowEventDto,
  type DocumentStore,
} from "@atlas/orchestrator";

/** Read side for workflows, runs, approvals, and documents. Commands go through the engine. */
export class WorkflowQueries {
  constructor(
    private readonly db: AtlasDatabase,
    private readonly documents: DocumentStore,
  ) {}

  async getWorkflow(id: string): Promise<WorkflowRun | null> {
    const row = await getWorkflowRun(this.db, id);
    return row ? toWorkflowDto(row) : null;
  }

  async listWorkflows(projectId: string, limit: number): Promise<WorkflowRun[]> {
    return (await listWorkflowRuns(this.db, projectId, limit)).map(toWorkflowDto);
  }

  async listEvents(workflowRunId: string): Promise<WorkflowEvent[]> {
    return (await listWorkflowEvents(this.db, workflowRunId)).map(toWorkflowEventDto);
  }

  async getApproval(id: string): Promise<Approval | null> {
    const row = await getApproval(this.db, id);
    return row ? toApprovalDto(row) : null;
  }

  async listApprovals(projectId: string, status?: ApprovalStatus): Promise<Approval[]> {
    return (await listApprovals(this.db, projectId, status)).map(toApprovalDto);
  }

  async listAllApprovals(status: ApprovalStatus | undefined, limit: number): Promise<Approval[]> {
    return (await listAllApprovals(this.db, status, limit)).map(toApprovalDto);
  }

  async listRunsForAgent(agentKey: string, limit: number): Promise<AgentRun[]> {
    return toAgentRunDtos(this.db, await listAgentRunsForAgent(this.db, agentKey, limit));
  }

  /** Project timeline across workflow, task, and agent events, newest first. */
  async listProjectEvents(projectId: string, limit: number): Promise<AtlasEvent[]> {
    return listProjectEvents(this.db, projectId, limit);
  }

  async getRun(runId: string): Promise<AgentRun | null> {
    const run = await getAgentRun(this.db, runId);
    if (!run) return null;
    const [dto] = await toAgentRunDtos(this.db, [run]);
    return dto ?? null;
  }

  async listRuns(projectId: string, limit: number): Promise<AgentRun[]> {
    return toAgentRunDtos(this.db, await listAgentRunsForProject(this.db, projectId, limit));
  }

  async listDocuments(projectId: string, type?: DocumentType): Promise<DocumentMetadata[]> {
    return (await listDocuments(this.db, projectId, type)).map(toDocumentMetadata);
  }

  async getDocument(id: string): Promise<DocumentWithContent | null> {
    const row = await getDocument(this.db, id);
    if (!row) return null;
    return { ...toDocumentMetadata(row), content: await this.documents.readJson(row) };
  }
}
