import type { Session } from "@atlas/contracts";
import { reactive } from "vue";

import { api } from "../api/endpoints.js";
import { connect, disconnect } from "../realtime/socket.js";

/** The signed-in owner (ADR-011). The cookie itself is HttpOnly and never visible here. */
export const session = reactive({ current: null as Session | null, checked: false });

export async function loadSession(): Promise<Session | null> {
  try {
    session.current = await api.session();
    connect();
  } catch {
    session.current = null;
  }
  session.checked = true;
  return session.current;
}

export async function signIn(token: string): Promise<void> {
  session.current = await api.signIn(token);
  session.checked = true;
  connect();
}

export async function signOut(): Promise<void> {
  disconnect();
  await api.signOut().catch(() => undefined);
  session.current = null;
}
