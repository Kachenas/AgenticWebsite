import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import {
  commandResultSchema,
  workspaceResourceLimitsSchema,
  type CommandResult,
} from "@atlas/contracts";
import { z } from "zod";

import {
  WorkspaceError,
  type BackgroundInput,
  type CommandInput,
  type CreateWorkspaceInput,
  type ProvisionedWorkspace,
  type RuntimeStatus,
  type WorkspaceErrorCode,
  type WorkspaceProvider,
} from "./provider.js";

/**
 * Remote workspaces (ADR-017). A workspace host runs next to Docker (an EC2 instance or a
 * developer machine) and exposes the `WorkspaceProvider` contract over HTTP. `RemoteWorkspaceProvider`
 * is the client: services that cannot run containers themselves (the API on Fargate) use it, and
 * behave exactly as with a local provider.
 *
 * Every request is signed with HMAC-SHA256 over method, path, timestamp, nonce, and body hash.
 * The host rejects unsigned, stale (over 60 s), and replayed requests. Use TLS (or a private
 * network) between client and host: the signature authenticates, it does not encrypt.
 */

export const REMOTE_PROTOCOL_VERSION = "atlas-workspace-host.v1";
const MAX_SKEW_MS = 60_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MIN_SECRET_LENGTH = 32;

function sign(
  secret: string,
  parts: { method: string; path: string; timestamp: string; nonce: string; body: string },
) {
  const bodyHash = createHash("sha256").update(parts.body).digest("hex");
  return createHmac("sha256", secret)
    .update(`${parts.method}\n${parts.path}\n${parts.timestamp}\n${parts.nonce}\n${bodyHash}`)
    .digest("hex");
}

const idSchema = z.uuid();
const operations = {
  create: z.strictObject({
    workspaceId: idSchema,
    projectId: idSchema,
    limits: workspaceResourceLimitsSchema,
  }),
  execute: z.strictObject({
    workspaceId: idSchema,
    /** Client-chosen id, so the client can cancel this execution and wait for it to stop. */
    executionId: z.uuid(),
    argv: z.array(z.string()).min(1).max(256),
    cwd: z.string().optional(),
    stdinBase64: z.string().optional(),
    timeoutMs: z.number().int().positive().max(7_200_000),
    maxOutputBytes: z
      .number()
      .int()
      .positive()
      .max(16 * 1024 * 1024),
  }),
  getStatus: z.strictObject({ workspaceId: idSchema, measureDisk: z.boolean().optional() }),
  startBackground: z.strictObject({
    workspaceId: idSchema,
    argv: z.array(z.string()).min(1).max(256),
    cwd: z.string(),
    env: z.record(z.string(), z.string()).optional(),
    pidFile: z.string(),
    logFile: z.string(),
  }),
  killProcesses: z.strictObject({ workspaceId: idSchema }),
  destroy: z.strictObject({ workspaceId: idSchema }),
  purgeFiles: z.strictObject({ workspaceId: idSchema }),
  listManaged: z.strictObject({}),
  cancel: z.strictObject({ executionId: z.uuid() }),
} as const;
type Operation = keyof typeof operations;

const errorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const WORKSPACE_ERROR_CODES = new Set<WorkspaceErrorCode>([
  "invalid_input",
  "workspace_unavailable",
  "provider_error",
  "timeout",
  "cancelled",
]);

// ------------------------------------------------------------------ host (server)

export interface WorkspaceHostOptions {
  provider: WorkspaceProvider;
  secret: string;
  host?: string;
  port: number;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

/** Serves a local provider to remote clients. */
export class WorkspaceHost {
  private server: Server | null = null;
  private readonly seen = new Map<string, number>();
  /** Running executions by client id: their abort controller and settled promise. */
  private readonly executions = new Map<
    string,
    { abort: AbortController; done: Promise<unknown> }
  >();

  constructor(private readonly options: WorkspaceHostOptions) {
    if (options.secret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `The workspace host secret must be at least ${String(MIN_SECRET_LENGTH)} characters`,
      );
    }
  }

  get port(): number {
    const address = this.server?.address();
    return typeof address === "object" && address ? address.port : this.options.port;
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    const server = this.server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.port, this.options.host ?? "127.0.0.1", () => {
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }

  private reply(response: ServerResponse, status: number, body: unknown): void {
    if (response.headersSent || response.destroyed) return;
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  }

  private fail(response: ServerResponse, status: number, code: string, message: string): void {
    this.reply(response, status, { error: { code, message } });
  }

  /** Verify signature, freshness, and that the nonce was not used before. */
  private authenticate(request: IncomingMessage, path: string, body: string): boolean {
    const timestamp = String(request.headers["x-atlas-timestamp"] ?? "");
    const nonce = String(request.headers["x-atlas-nonce"] ?? "");
    const signature = String(request.headers["x-atlas-signature"] ?? "");
    const at = Number(timestamp);
    if (!Number.isFinite(at) || Math.abs(Date.now() - at) > MAX_SKEW_MS) return false;
    if (!/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) return false;
    const expected = sign(this.options.secret, {
      method: request.method ?? "",
      path,
      timestamp,
      nonce,
      body,
    });
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false;
    const now = Date.now();
    for (const [key, seenAt] of this.seen)
      if (now - seenAt > 2 * MAX_SKEW_MS) this.seen.delete(key);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now);
    return true;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "").split("?")[0] ?? "";
    if (request.method === "GET" && path === "/health") {
      this.reply(response, 200, { status: "ok", protocol: REMOTE_PROTOCOL_VERSION });
      return;
    }
    const match = /^\/v1\/([A-Za-z]+)$/.exec(path);
    const operation = match?.[1] as Operation | undefined;
    if (request.method !== "POST" || !operation || !(operation in operations)) {
      this.fail(response, 404, "not_found", "Unknown operation");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        this.fail(response, 413, "invalid_input", "Request too large");
        return;
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString("utf8");
    if (!this.authenticate(request, path, body)) {
      this.options.log?.("refused unauthenticated workspace host request", { operation });
      this.fail(response, 401, "unauthorized", "Invalid or replayed signature");
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(body || "{}");
    } catch {
      this.fail(response, 400, "invalid_input", "Invalid JSON");
      return;
    }
    const parsed = operations[operation].safeParse(json);
    if (!parsed.success) {
      this.fail(response, 400, "invalid_input", "Invalid request");
      return;
    }
    // A closed connection (client cancelled or timed out) cancels the command.
    const abort = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) abort.abort();
    });
    try {
      const result = await this.dispatch(operation, parsed.data, abort.signal);
      this.reply(response, 200, { result: result ?? null });
    } catch (error) {
      if (error instanceof WorkspaceError) {
        this.fail(response, 422, error.code, error.message);
      } else {
        this.options.log?.("workspace host operation failed", { operation });
        this.fail(response, 500, "provider_error", "Workspace operation failed");
      }
    }
  }

  private async dispatch(
    operation: Operation,
    input: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    const { provider } = this.options;
    switch (operation) {
      case "create":
        return provider.create(input as CreateWorkspaceInput);
      case "execute": {
        const { workspaceId, executionId, stdinBase64, ...rest } = input as z.infer<
          (typeof operations)["execute"]
        >;
        const abort = new AbortController();
        signal.addEventListener("abort", () => {
          abort.abort();
        });
        const done = provider.execute(workspaceId, {
          ...rest,
          ...(stdinBase64 === undefined ? {} : { stdin: Buffer.from(stdinBase64, "base64") }),
          signal: abort.signal,
        });
        this.executions.set(executionId, { abort, done: done.catch(() => undefined) });
        try {
          return await done;
        } finally {
          this.executions.delete(executionId);
        }
      }
      case "cancel": {
        // Abort the execution and return only once its processes are gone.
        const execution = this.executions.get((input as { executionId: string }).executionId);
        if (!execution) return { cancelled: false };
        execution.abort.abort();
        await execution.done;
        return { cancelled: true };
      }
      case "getStatus": {
        const { workspaceId, measureDisk } = input as z.infer<(typeof operations)["getStatus"]>;
        return provider.getStatus(workspaceId, measureDisk === undefined ? {} : { measureDisk });
      }
      case "startBackground": {
        const { workspaceId, ...rest } = input as z.infer<(typeof operations)["startBackground"]>;
        return provider.startBackground(workspaceId, rest);
      }
      case "killProcesses":
        return provider.killProcesses((input as { workspaceId: string }).workspaceId);
      case "destroy":
        return provider.destroy((input as { workspaceId: string }).workspaceId);
      case "purgeFiles":
        return provider.purgeFiles((input as { workspaceId: string }).workspaceId);
      case "listManaged":
        return provider.listManaged();
    }
  }
}

// ------------------------------------------------------------------ client

export interface RemoteProviderOptions {
  /** Base URL of the workspace host, e.g. https://workspaces.internal:7443 */
  url: string;
  secret: string;
  /** Provider name and container root reported by the host's provider. */
  name?: string;
  containerRoot?: string;
  /** Extra time allowed over a command's own timeout before the request is abandoned. */
  requestSlackMs?: number;
}

export class RemoteWorkspaceProvider implements WorkspaceProvider {
  readonly name: string;
  readonly containerRoot: string;
  private readonly base: URL;

  constructor(private readonly options: RemoteProviderOptions) {
    if (options.secret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `The workspace host secret must be at least ${String(MIN_SECRET_LENGTH)} characters`,
      );
    }
    this.base = new URL(options.url);
    if (this.base.protocol !== "https:" && this.base.protocol !== "http:") {
      throw new Error("The workspace host URL must be http(s)");
    }
    this.name = options.name ?? "remote-docker";
    this.containerRoot = options.containerRoot ?? "/workspace";
  }

  private async call<T>(
    operation: Operation,
    input: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const path = `/v1/${operation}`;
    const body = JSON.stringify(input);
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString("hex");
    const signature = sign(this.options.secret, { method: "POST", path, timestamp, nonce, body });
    const signals = [AbortSignal.timeout(options.timeoutMs ?? 120_000)];
    if (options.signal) signals.push(options.signal);
    let response: Response;
    try {
      response = await fetch(new URL(path, this.base), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-atlas-timestamp": timestamp,
          "x-atlas-nonce": nonce,
          "x-atlas-signature": signature,
        },
        body,
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (options.signal?.aborted)
        throw new WorkspaceError("cancelled", "The command was cancelled");
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new WorkspaceError("timeout", `Workspace host ${operation} timed out`);
      }
      throw new WorkspaceError("workspace_unavailable", "The workspace host is unreachable");
    }
    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = errorSchema.safeParse(json);
      const code = error.success ? error.data.error.code : "provider_error";
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.has(code as WorkspaceErrorCode)
          ? (code as WorkspaceErrorCode)
          : "provider_error",
        error.success
          ? error.data.error.message
          : `Workspace host returned ${String(response.status)}`,
      );
    }
    return (json as { result: T }).result;
  }

  async create(input: CreateWorkspaceInput): Promise<ProvisionedWorkspace> {
    return this.call("create", { ...input }, { timeoutMs: 15 * 60_000 });
  }

  async execute(workspaceId: string, input: CommandInput): Promise<CommandResult> {
    const executionId = randomUUID();
    // On cancellation, ask the host to stop the command and wait until it has, as the local
    // provider does; the dropped request is only a fallback.
    const pending: { cancel: Promise<unknown> | null } = { cancel: null };
    const onAbort = () => {
      pending.cancel = this.call("cancel", { executionId }, { timeoutMs: 30_000 }).catch(
        () => undefined,
      );
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.executeRemote(workspaceId, executionId, input);
    } catch (error) {
      if (pending.cancel) await pending.cancel;
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async executeRemote(
    workspaceId: string,
    executionId: string,
    input: CommandInput,
  ): Promise<CommandResult> {
    const result = await this.call<unknown>(
      "execute",
      {
        workspaceId,
        executionId,
        argv: [...input.argv],
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.stdin === undefined
          ? {}
          : { stdinBase64: Buffer.from(input.stdin).toString("base64") }),
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
      },
      {
        timeoutMs: input.timeoutMs + (this.options.requestSlackMs ?? 30_000),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    return commandResultSchema.parse(result);
  }

  async getStatus(
    workspaceId: string,
    options: { measureDisk?: boolean } = {},
  ): Promise<RuntimeStatus> {
    return this.call("getStatus", { workspaceId, ...options });
  }

  async startBackground(workspaceId: string, input: BackgroundInput): Promise<void> {
    await this.call("startBackground", { workspaceId, ...input });
  }

  async killProcesses(workspaceId: string): Promise<void> {
    await this.call("killProcesses", { workspaceId });
  }

  async destroy(workspaceId: string): Promise<void> {
    await this.call("destroy", { workspaceId });
  }

  async purgeFiles(workspaceId: string): Promise<boolean> {
    return this.call("purgeFiles", { workspaceId }, { timeoutMs: 10 * 60_000 });
  }

  async listManaged(): Promise<string[]> {
    return this.call("listManaged", {});
  }
}
