// Start the site and API: HOST (default 127.0.0.1), PORT (default 4173), DATA_DIR (default ./data).

import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp } from "./app.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4173);
const dataDir = path.resolve(root, process.env.DATA_DIR ?? "data");

createApp({ siteRoot: path.join(root, "dist"), dataDir }).listen(port, host, () => {
  process.stdout.write(`Site and API at http://${host}:${port}/\n`);
});
