import { spawn } from "node:child_process";

/** Collects at most `limit` bytes of a stream and counts the rest. */
export class BoundedBuffer {
  private readonly chunks: Buffer[] = [];
  private kept = 0;
  total = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length;
    const room = this.limit - this.kept;
    if (room <= 0) return;
    const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
    this.chunks.push(slice);
    this.kept += slice.length;
  }

  get truncated(): boolean {
    return this.total > this.kept;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export interface SpawnResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: BoundedBuffer;
  stderr: BoundedBuffer;
  /** Killed because it ran past `hardTimeoutMs`. */
  killedByTimeout: boolean;
  /** Killed because `signal` aborted. */
  killedByAbort: boolean;
  /** Killed because output exceeded `killAfterOutputBytes`. */
  killedByOutput: boolean;
  durationMs: number;
}

export interface SpawnOptions {
  stdin?: string | Uint8Array;
  maxOutputBytes: number;
  /** Host-side backstop; the process is killed if it is still running after this. */
  hardTimeoutMs: number;
  /** Kill the process if total output on either stream exceeds this. */
  killAfterOutputBytes?: number;
  signal?: AbortSignal;
  /** Environment for the spawned host process (e.g. the docker CLI), not for the workload. */
  env?: NodeJS.ProcessEnv;
}

/** Spawn a host process without a shell, with bounded output and timeouts. */
export function spawnBounded(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: options.env ?? process.env,
    });
    const stdout = new BoundedBuffer(options.maxOutputBytes);
    const stderr = new BoundedBuffer(options.maxOutputBytes);
    let killedByTimeout = false;
    let killedByAbort = false;
    let killedByOutput = false;

    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      killedByTimeout = true;
      kill();
    }, options.hardTimeoutMs);
    const onAbort = () => {
      killedByAbort = true;
      kill();
    };
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const watch = (buffer: BoundedBuffer) => (chunk: Buffer) => {
      buffer.push(chunk);
      if (
        options.killAfterOutputBytes !== undefined &&
        buffer.total > options.killAfterOutputBytes
      ) {
        killedByOutput = true;
        kill();
      }
    };
    child.stdout.on("data", watch(stdout));
    child.stderr.on("data", watch(stderr));
    // A closed stdin (e.g. the process exited early) must not crash the broker.
    child.stdin.on("error", () => undefined);
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();

    child.on("error", (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        signal,
        stdout,
        stderr,
        killedByTimeout,
        killedByAbort,
        killedByOutput,
        durationMs: Date.now() - started,
      });
    });
  });
}
