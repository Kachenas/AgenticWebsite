// Atlas preview server, executed INSIDE the workspace container (ADR-010).
//
// Usage: node /opt/atlas/static-server.mjs <root> <port>
// Serves files under <root> on 127.0.0.1 only (the workspace has no network; the QA browser
// shares this container's loopback). GET/HEAD only; paths resolve with realpath and must stay
// inside <root>; directories serve index.html; .git is never served.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const [rootArg, portArg] = process.argv.slice(2);
const root = fs.realpathSync(rootArg ?? ".");
const port = Number(portArg);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  process.stderr.write("invalid port\n");
  process.exit(2);
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
};

function within(candidate) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function resolve(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.split("/").includes(".git")) return null;
  let target = path.resolve(root, `.${decoded}`);
  if (!within(target)) return null;
  try {
    target = fs.realpathSync(target);
  } catch {
    return null;
  }
  if (!within(target)) return null;
  let stat = fs.statSync(target);
  if (stat.isDirectory()) {
    target = path.join(target, "index.html");
    try {
      target = fs.realpathSync(target);
      stat = fs.statSync(target);
    } catch {
      return null;
    }
    if (!within(target)) return null;
  }
  return stat.isFile() ? { file: target, size: stat.size } : null;
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const found = resolve(url.pathname);
  if (!found) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  res.writeHead(200, {
    "content-type": TYPES[path.extname(found.file).toLowerCase()] ?? "application/octet-stream",
    "content-length": found.size,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(found.file).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`preview listening on 127.0.0.1:${port}\n`);
});
