import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";

import type { PreviewPublisher } from "@atlas/orchestrator";

/**
 * Optional local previews of delivered sites (ADR-015). Enabled by LOCAL_PREVIEW_PORT.
 *
 * Each preview gets a random token and its own origin, `http://p-<token>.localhost:<port>/`, so
 * agent-written pages never share an origin with the office or the API (no cookies, no API
 * access). The server listens on loopback only, serves files Atlas copied out of the workspace
 * (the build output, read through the workspace's file operations), and refuses any request whose
 * Host is not a preview host (DNS-rebinding protection).
 */

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".ico": "image/x-icon",
};

const HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store",
  // Same-origin assets only; the preview cannot call out (static previews have no API).
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'self'",
};

const TOKEN = /^[0-9a-f]{32}$/;
const HOST = /^p-([0-9a-f]{32})\.localhost(?::\d+)?$/;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface LocalPreviewOptions {
  rootDir: string;
  port: number;
  host?: string;
}

function safeRelative(file: string): string | null {
  const normalised = path.posix.normalize(file.replaceAll("\\", "/"));
  if (
    normalised.startsWith("/") ||
    normalised === "." ||
    normalised.split("/").some((part) => part === ".." || part === "")
  ) {
    return null;
  }
  return normalised;
}

export class LocalPreviewServer implements PreviewPublisher {
  private server: Server | null = null;

  constructor(private readonly options: LocalPreviewOptions) {}

  get port(): number {
    const address = this.server?.address();
    return typeof address === "object" && address ? address.port : this.options.port;
  }

  urlFor(token: string): string {
    return `http://p-${token}.localhost:${String(this.port)}/`;
  }

  async publish(deliveryId: string, files: { path: string; content: Buffer }[]): Promise<string> {
    const token = randomBytes(16).toString("hex");
    const dir = path.join(this.options.rootDir, token);
    await mkdir(dir, { recursive: true });
    for (const file of files) {
      const relative = safeRelative(file.path);
      if (!relative || file.content.length > MAX_FILE_BYTES) continue;
      const target = path.join(dir, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content, { flag: "wx" });
    }
    await writeFile(path.join(this.options.rootDir, `${token}.delivery`), deliveryId);
    return this.urlFor(token);
  }

  /** Tokens of previews on disk (survive restarts). */
  async tokens(): Promise<string[]> {
    const entries = await readdir(this.options.rootDir).catch(() => []);
    return entries.filter((name) => TOKEN.test(name));
  }

  async start(): Promise<void> {
    await mkdir(this.options.rootDir, { recursive: true });
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500, HEADERS);
        response.end();
      });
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
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const token = HOST.exec(request.headers.host ?? "")?.[1];
    if (!token) {
      response.writeHead(421, { ...HEADERS, "content-type": "text/plain; charset=utf-8" });
      response.end("Unknown preview host");
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { ...HEADERS, allow: "GET, HEAD" });
      response.end();
      return;
    }
    const root = path.join(this.options.rootDir, token);
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://preview").pathname);
    } catch {
      response.writeHead(400, HEADERS);
      response.end();
      return;
    }
    const relative = safeRelative(
      pathname.replace(/^\/+/, "").replace(/\/$/, "/index.html") || "index.html",
    );
    const candidates = relative ? [relative, `${relative}/index.html`] : [];
    for (const candidate of [...candidates, "404.html"]) {
      const file = path.join(root, candidate);
      if (!file.startsWith(`${root}${path.sep}`)) continue;
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) continue;
      const status = candidate === "404.html" && !candidates.includes("404.html") ? 404 : 200;
      response.writeHead(status, {
        ...HEADERS,
        "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      });
      response.end(request.method === "HEAD" ? undefined : await readFile(file));
      return;
    }
    response.writeHead(404, { ...HEADERS, "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}
