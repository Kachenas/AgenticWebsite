// Serve the built site for local preview: HOST (default 127.0.0.1) and PORT (default 4173).

import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { serveStatic } from "./lib/static.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4173);

const server = createServer((request, response) => {
  serveStatic(root, request, response)
    .then((handled) => {
      if (!handled) {
        response.writeHead(405, { allow: "GET, HEAD" });
        response.end();
      }
    })
    .catch(() => {
      response.writeHead(500);
      response.end();
    });
});
server.listen(port, host, () => {
  process.stdout.write(`Preview at http://${host}:${port}/\n`);
});
