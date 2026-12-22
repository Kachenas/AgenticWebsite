// Minimal static file handler for the built site (no dependencies). Used by `npm run preview`
// and by any server that also serves the site.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".woff2": "font/woff2",
};

export const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

async function fileAt(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  } catch {
    return null;
  }
  const resolved = path.resolve(root, `.${path.posix.normalize(`/${decoded}`)}`);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return null;
  const info = await stat(resolved).catch(() => null);
  if (info?.isDirectory()) return fileAt(root, `${decoded.replace(/\/$/, "")}/index.html`);
  return info?.isFile() ? resolved : null;
}

/** Serve `root` for GET/HEAD requests; returns false when the request was not handled. */
export async function serveStatic(root, request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const absolute = path.resolve(root);
  let file = await fileAt(absolute, request.url ?? "/");
  let status = 200;
  if (!file) {
    file = await fileAt(absolute, "/404.html");
    status = 404;
  }
  if (!file) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    response.end("Not found");
    return true;
  }
  response.writeHead(status, {
    "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    "cache-control": "no-cache",
    ...SECURITY_HEADERS,
  });
  if (request.method === "HEAD") response.end();
  else createReadStream(file).pipe(response);
  return true;
}
