/** Display helpers. Everything is rendered as text; nothing here produces HTML. */

export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.round((now - new Date(iso).getTime()) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 3_600) return `${String(Math.round(seconds / 60))} min ago`;
  if (seconds < 86_400) return `${String(Math.round(seconds / 3_600))} h ago`;
  return new Date(iso).toLocaleDateString();
}

export function label(value: string): string {
  return value.replaceAll("_", " ").replaceAll(".", " · ");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong";
}

/** One-line summary of an event's payload for the timeline. */
export function eventSummary(payload: Record<string, unknown>): string {
  const str = (v: unknown) =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : null;
  const from = str(payload["from"]);
  const to = str(payload["to"]);
  if (from !== null && to !== null) return `${label(from)} → ${label(to)}`;
  if (to !== null) return `→ ${label(to)}`;
  for (const key of ["reason", "outcome", "decision", "testCaseKey", "count"]) {
    const value = str(payload[key]);
    if (value !== null) return `${key}: ${value}`;
  }
  return "";
}

export type Tone = "good" | "bad" | "warn" | "busy" | "neutral";

const TONES: Record<Exclude<Tone, "neutral">, readonly string[]> = {
  good: [
    "completed",
    "approved",
    "passed",
    "qa_passed",
    "implemented",
    "verified",
    "ready",
    "online",
    "active",
    "ok",
    "fresh",
    "succeeded",
  ],
  bad: [
    "failed",
    "rejected",
    "escalated",
    "qa_failed",
    "cancelled",
    "offline",
    "critical",
    "stale",
    "orphaned",
    "exhausted",
    "denied",
  ],
  warn: [
    "waiting",
    "blocked",
    "in_review",
    "needs_review",
    "paused",
    "pending",
    "open",
    "major",
    "connecting",
    "degraded",
    "stalled",
    "warning",
    "experimental",
    "draining",
    "disabled",
    "revision_requested",
  ],
  busy: [
    "running",
    "working",
    "thinking",
    "planning",
    "testing",
    "reviewing",
    "starting",
    "queued",
    "in_progress",
    "building",
  ],
};

/** Colour family for a status, shared by badges and the 3D office indicators. */
export function statusTone(status: string): Tone {
  for (const tone of ["good", "bad", "warn", "busy"] as const) {
    if (TONES[tone].includes(status)) return tone;
  }
  return "neutral";
}
