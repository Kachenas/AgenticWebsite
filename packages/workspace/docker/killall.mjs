// Atlas workspace process reaper, executed INSIDE the workspace container (ADR-009).
//
// Kills every process except PID 1 (tini), the keep-alive child (`sleep infinity`), and itself.
// `kill -9 -1` is not usable: it also kills the keep-alive, after which tini exits and the
// container stops. Prints {"killed": n}.
import fs from "node:fs";

const processes = [];
for (const name of fs.readdirSync("/proc")) {
  if (!/^\d+$/.test(name)) continue;
  const pid = Number(name);
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after the parenthesised command: state, ppid, ...
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    processes.push({ pid, ppid, cmdline });
  } catch {
    // The process exited while we were reading it.
  }
}

// The keep-alive is tini's first child; later orphans re-parented to PID 1 have higher pids.
const keepAlive = processes
  .filter((p) => p.ppid === 1 && p.cmdline === "sleep\0infinity\0")
  .map((p) => p.pid)
  .sort((a, b) => a - b)[0];

let killed = 0;
for (const { pid } of processes) {
  if (pid === 1 || pid === process.pid || pid === keepAlive) continue;
  try {
    process.kill(pid, "SIGKILL");
    killed += 1;
  } catch {
    // Already gone, or not ours to signal.
  }
}
process.stdout.write(JSON.stringify({ killed }));
