import { gzipSync } from "node:zlib";

/**
 * Deterministic tar.gz writer for delivery packages (POSIX ustar; regular files only). Entries get
 * mode 0644, uid/gid 0, and mtime 0, so the same contents always give the same bytes. Archives are
 * only ever written by Atlas, never parsed, so untrusted archives are never extracted on the host.
 */

export interface TarEntry {
  path: string;
  content: Buffer | string;
}

const BLOCK = 512;

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

function splitPath(name: string): { name: string; prefix: string } {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: "" };
  for (let i = name.lastIndexOf("/"); i > 0; i = name.lastIndexOf("/", i - 1)) {
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) {
      return { name: rest, prefix };
    }
  }
  throw new Error(`path too long for a tar entry: ${name}`);
}

function header(path: string, size: number): Buffer {
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new Error(`unsafe tar entry path: ${path}`);
  }
  const block = Buffer.alloc(BLOCK, 0);
  const { name, prefix } = splitPath(path);
  block.write(name, 0, 100, "utf8");
  block.write(octal(0o644, 8), 100, 8, "ascii");
  block.write(octal(0, 8), 108, 8, "ascii");
  block.write(octal(0, 8), 116, 8, "ascii");
  block.write(octal(size, 12), 124, 12, "ascii");
  block.write(octal(0, 12), 136, 12, "ascii");
  block.write("        ", 148, 8, "ascii");
  block.write("0", 156, 1, "ascii");
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  block.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return block;
}

export function createTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) throw new Error(`duplicate tar entry: ${entry.path}`);
    seen.add(entry.path);
    const content = typeof entry.content === "string" ? Buffer.from(entry.content) : entry.content;
    parts.push(header(entry.path, content.length), content);
    const padding = (BLOCK - (content.length % BLOCK)) % BLOCK;
    if (padding > 0) parts.push(Buffer.alloc(padding, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

export function createTarGz(entries: readonly TarEntry[]): Buffer {
  return gzipSync(createTar(entries), { level: 9 });
}
