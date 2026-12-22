// HTTP server: the built site plus a small JSON API. No dependencies.
//
//   GET  /api/health   → { status: "ok" }
//   POST /api/contact  → 202 { status: "received" }, or 400 { errors }
//
// Inquiries are appended to DATA_DIR/inquiries.jsonl. Replace `storeInquiry` to send email or
// write to a database.

import { appendFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

import { SECURITY_HEADERS, serveStatic } from "../scripts/lib/static.mjs";
import { validateInquiry } from "./contact.mjs";

const MAX_BODY_BYTES = 16 * 1024;

function json(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return { error: 413 };
    chunks.push(chunk);
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { error: 400 };
  }
}

export function createApp({ siteRoot, dataDir }) {
  const storeInquiry = async (inquiry) => {
    await mkdir(dataDir, { recursive: true });
    const record = { ...inquiry, receivedAt: new Date().toISOString() };
    await appendFile(path.join(dataDir, "inquiries.jsonl"), `${JSON.stringify(record)}\n`);
  };

  return createServer((request, response) => {
    const url = request.url ?? "/";
    const handle = async () => {
      if (url === "/api/health") {
        if (request.method !== "GET") return json(response, 405, { error: "Method not allowed" });
        return json(response, 200, { status: "ok" });
      }
      if (url === "/api/contact") {
        if (request.method !== "POST") return json(response, 405, { error: "Method not allowed" });
        if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
          return json(response, 415, { error: "Send application/json" });
        }
        const body = await readJson(request);
        if (body.error === 413) return json(response, 413, { error: "Request too large" });
        if (body.error) return json(response, 400, { errors: { body: "Invalid JSON" } });
        const result = validateInquiry(body.value);
        if (!result.ok) return json(response, 400, { errors: result.errors });
        await storeInquiry(result.value);
        return json(response, 202, { status: "received" });
      }
      if (url.startsWith("/api/")) return json(response, 404, { error: "Not found" });
      if (!(await serveStatic(siteRoot, request, response))) {
        response.writeHead(405, { allow: "GET, HEAD" });
        response.end();
      }
    };
    handle().catch(() => {
      if (!response.headersSent) json(response, 500, { error: "Internal error" });
      else response.end();
    });
  });
}
