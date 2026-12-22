import { SOCKET_EVENTS, atlasEventSchema, type AtlasEvent } from "@atlas/contracts";
import { io, type Socket } from "socket.io-client";
import { reactive } from "vue";

import { EventDeduper } from "../state/events.js";

export type ConnectionState = "offline" | "connecting" | "online";

/** Reactive connection status for the header indicator. */
export const connection = reactive<{ state: ConnectionState; lastResyncAt: string | null }>({
  state: "offline",
  /** When the UI last re-fetched everything after (re)connecting. */
  lastResyncAt: null,
});

export interface RealtimeListener {
  onEvent?: (event: AtlasEvent) => void;
  /** Re-fetch authoritative state (after reconnect or a server resync hint). */
  onResync?: () => void;
}

const listeners = new Set<RealtimeListener>();
const deduper = new EventDeduper();
let socket: Socket | null = null;

function resyncAll(): void {
  connection.lastResyncAt = new Date().toISOString();
  for (const listener of listeners) listener.onResync?.();
}

/**
 * Deliver one raw socket message. Invalid messages are ignored; repeated ones are dropped.
 * Exported for tests.
 */
export function deliver(raw: unknown): void {
  const parsed = atlasEventSchema.safeParse(raw);
  if (!parsed.success || !deduper.add(parsed.data.eventId)) return;
  for (const listener of listeners) listener.onEvent?.(parsed.data);
}

/**
 * Connect with the session cookie (same origin via the proxy). Notifications are hints only:
 * every (re)connect triggers a full re-fetch, so missed events never leave stale state.
 */
export function connect(): void {
  if (socket) return;
  connection.state = "connecting";
  socket = io({ path: "/socket.io", withCredentials: true, transports: ["websocket", "polling"] });
  socket.on("connect", () => {
    connection.state = "online";
    resyncAll();
  });
  socket.on("disconnect", () => {
    connection.state = "offline";
  });
  socket.on("connect_error", () => {
    connection.state = "offline";
  });
  socket.io.on("reconnect_attempt", () => {
    connection.state = "connecting";
  });
  socket.on(SOCKET_EVENTS.event, deliver);
  socket.on(SOCKET_EVENTS.resync, resyncAll);
}

export function disconnect(): void {
  socket?.disconnect();
  socket = null;
  connection.state = "offline";
}

export function listen(listener: RealtimeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tests: simulate a (re)connect resync. */
export function simulateResync(): void {
  resyncAll();
}
