import type { CodingRuntime, ModelProvider } from "@atlas/agent-runtime";
import type { AgentRegistry } from "@atlas/agents";
import type { AtlasDatabase } from "@atlas/database";
import type { ObjectStorage } from "@atlas/storage";
import type { WorkspaceProvider } from "@atlas/workspace";

import type { Logger } from "./agent-step.js";
import {
  DEVELOPER_KEY,
  DeveloperExecutionService,
  type DeveloperConfig,
} from "./developer/service.js";
import { DocumentStore } from "./documents.js";
import type { ExecutionDispatcher } from "./execution.js";
import { WebsiteFactory, type PreviewPublisher } from "./factory/service.js";
import type { TemplateSource } from "./factory/source.js";
import { QA_KEY, QaService, type BrowserRunner, type QaConfig } from "./qa/service.js";
import { TaskService } from "./tasks/service.js";
import { WorkspaceService, type WorkspaceServiceConfig } from "./workspaces/service.js";

/**
 * The execution services wired together (ADR-017), so the API and workers build them the same way.
 * With a `dispatcher`, runs and builds are queued for workers instead of executing here; workers
 * build the stack without one and with `advanceLoops: false`.
 */
export interface ExecutionStackOptions {
  db: AtlasDatabase;
  storage: ObjectStorage;
  registry: AgentRegistry;
  agentIds: ReadonlyMap<string, string>;
  workspaceProvider: WorkspaceProvider;
  workspace: WorkspaceServiceConfig;
  browser: BrowserRunner;
  codingRuntime: CodingRuntime;
  qaProvider: ModelProvider;
  templates: TemplateSource;
  developer: DeveloperConfig;
  qa: QaConfig;
  logger: Logger;
  preview?: PreviewPublisher;
  dispatcher?: ExecutionDispatcher;
  advanceLoops?: boolean;
}

export interface ExecutionStack {
  documents: DocumentStore;
  tasks: TaskService;
  workspaces: WorkspaceService;
  factory: WebsiteFactory;
  developer: DeveloperExecutionService;
  qa: QaService;
}

export function buildExecutionStack(options: ExecutionStackOptions): ExecutionStack {
  const { db, storage, registry, logger, dispatcher } = options;
  const agentId = (key: string) => {
    const id = options.agentIds.get(key);
    if (!id) throw new Error(`${key} agent is not registered`);
    return id;
  };
  const documents = new DocumentStore(db, storage);
  const tasks = new TaskService(db, documents, registry);
  const workspaces = new WorkspaceService(db, options.workspaceProvider, options.workspace, logger);
  const factory = new WebsiteFactory({
    db,
    documents,
    storage,
    workspaces,
    templates: options.templates,
    logger,
    ...(options.preview ? { preview: options.preview } : {}),
    ...(dispatcher ? { dispatcher } : {}),
  });
  const developer = new DeveloperExecutionService({
    db,
    documents,
    tasks,
    registry,
    workspaces,
    runtime: options.codingRuntime,
    agentId: agentId(DEVELOPER_KEY),
    config: options.developer,
    logger,
    factory,
    ...(dispatcher ? { dispatcher } : {}),
  });
  const qa = new QaService({
    db,
    documents,
    storage,
    tasks,
    registry,
    workspaces,
    developer,
    browser: options.browser,
    provider: options.qaProvider,
    agentId: agentId(QA_KEY),
    config: options.qa,
    logger,
    factory,
    ...(dispatcher ? { dispatcher } : {}),
    ...(options.advanceLoops === undefined ? {} : { advanceLoops: options.advanceLoops }),
  });
  return { documents, tasks, workspaces, factory, developer, qa };
}
