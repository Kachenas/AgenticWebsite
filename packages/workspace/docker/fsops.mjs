// Atlas workspace file operations, executed INSIDE the workspace container (ADR-009).
//
// Usage: node /opt/atlas/fsops.mjs <read|write|list> '<json args>'   (write content on stdin)
// Prints exactly one JSON object. Every path is resolved with realpath and must stay inside
// `root`, so symlinks cannot redirect a read or write outside the assigned workspace.
// Running here (not on the host) means a hostile symlink can at worst reach the container's
// own read-only filesystem, never host files.
import fs from "node:fs";
import path from "node:path";

const SKIPPED_DIRS = new Set(["node_modules"]);

class OpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function within(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function realRoot(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new OpError("invalid_path", "root must be absolute");
  }
  try {
    return fs.realpathSync(root);
  } catch {
    throw new OpError("not_found", "workspace root does not exist");
  }
}

function lexicalTarget(rootReal, relative) {
  if (typeof relative !== "string" || relative.includes("\0") || path.isAbsolute(relative)) {
    throw new OpError("invalid_path", "path must be relative to the workspace");
  }
  const target = path.resolve(rootReal, relative);
  if (!within(rootReal, target))
    throw new OpError("outside_workspace", "path escapes the workspace");
  return target;
}

function realExisting(rootReal, target) {
  let real;
  try {
    real = fs.realpathSync(target);
  } catch (error) {
    if (error && error.code === "ENOENT") throw new OpError("not_found", "file not found");
    throw error;
  }
  if (!within(rootReal, real)) {
    throw new OpError("outside_workspace", "path resolves outside the workspace");
  }
  return real;
}

function readStdin(maxBytes) {
  const chunks = [];
  let total = 0;
  const buffer = Buffer.alloc(64 * 1024);
  for (;;) {
    let read;
    try {
      read = fs.readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      if (error && error.code === "EAGAIN") continue;
      if (error && error.code === "EOF") break;
      throw error;
    }
    if (read === 0) break;
    total += read;
    if (total > maxBytes) throw new OpError("too_large", `content exceeds ${maxBytes} bytes`);
    chunks.push(Buffer.from(buffer.subarray(0, read)));
  }
  return Buffer.concat(chunks);
}

function opRead(args) {
  const rootReal = realRoot(args.root);
  const real = realExisting(rootReal, lexicalTarget(rootReal, args.path));
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new OpError("not_a_file", "path is not a regular file");
  const limit = Math.min(stat.size, args.maxBytes);
  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(limit);
    const read = limit === 0 ? 0 : fs.readSync(fd, buffer, 0, limit, 0);
    const bytes = buffer.subarray(0, read);
    const binary = bytes.subarray(0, 8192).includes(0);
    return {
      ok: true,
      sizeBytes: stat.size,
      truncated: stat.size > args.maxBytes,
      binary,
      content: binary ? "" : bytes.toString("utf8"),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function opWrite(args) {
  const rootReal = realRoot(args.root);
  const target = lexicalTarget(rootReal, args.path);
  if (target === rootReal) throw new OpError("invalid_path", "cannot write the workspace root");

  // The nearest existing ancestor must resolve inside the root before any directory is created.
  let ancestor = path.dirname(target);
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  realExisting(rootReal, ancestor);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  realExisting(rootReal, path.dirname(target));

  let created = true;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink())
      throw new OpError("symlink_target", "refusing to write through a symlink");
    if (!stat.isFile()) throw new OpError("not_a_file", "path is not a regular file");
    created = false;
  } catch (error) {
    if (error instanceof OpError) throw error;
    if (!(error && error.code === "ENOENT")) throw error;
  }

  const content = readStdin(args.maxBytes);
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
  const fd = fs.openSync(target, flags, 0o644);
  try {
    fs.writeSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, sizeBytes: content.length, created };
}

function opList(args) {
  const rootReal = realRoot(args.root);
  const start = realExisting(rootReal, lexicalTarget(rootReal, args.path ?? "."));
  if (!fs.statSync(start).isDirectory())
    throw new OpError("not_a_directory", "path is not a directory");

  const entries = [];
  let truncated = false;
  const walk = (dir, depth) => {
    const children = fs.readdirSync(dir, { withFileTypes: true });
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (entries.length >= args.maxEntries) {
        truncated = true;
        return;
      }
      // `.git` is hidden whatever its type: in a worktree it is a file pointing at the repo.
      if (child.name === ".git") continue;
      const full = path.join(dir, child.name);
      const rel = path.relative(rootReal, full);
      if (child.isSymbolicLink()) {
        entries.push({ path: rel, type: "symlink" });
      } else if (child.isDirectory()) {
        const skipped = SKIPPED_DIRS.has(child.name);
        entries.push({ path: rel, type: "directory", ...(skipped ? { skipped: true } : {}) });
        if (!skipped && depth < args.maxDepth) walk(full, depth + 1);
      } else if (child.isFile()) {
        entries.push({ path: rel, type: "file", sizeBytes: fs.statSync(full).size });
      }
    }
  };
  walk(start, 1);
  return { ok: true, entries, truncated };
}

const OPS = { read: opRead, write: opWrite, list: opList };

try {
  const op = OPS[process.argv[2]];
  if (!op) throw new OpError("invalid_operation", "unknown operation");
  const args = JSON.parse(process.argv[3] ?? "{}");
  process.stdout.write(JSON.stringify(op(args)));
} catch (error) {
  const known = error instanceof OpError;
  process.stdout.write(
    JSON.stringify({
      ok: false,
      code: known ? error.code : "io_error",
      message: known ? error.message : "file operation failed",
    }),
  );
}
