import { z } from "zod";

import { actorTypeSchema } from "./statuses.js";

/**
 * Authentication and realtime contracts (Phase 7, ADR-011, ADR-012).
 */

// ------------------------------------------------------------------ authentication

/** `POST /auth/session` */
export const createSessionInputSchema = z.strictObject({
  token: z.string().min(1).max(512),
});

export const ROLES = ["owner"] as const;
export const roleSchema = z.enum(ROLES);
export type Role = z.infer<typeof roleSchema>;

export const sessionSchema = z.strictObject({
  user: z.strictObject({ id: z.string(), role: roleSchema }),
  expiresAt: z.iso.datetime(),
});
export type Session = z.infer<typeof sessionSchema>;

// ------------------------------------------------------------------ events

/**
 * Event streams: each is a durable event table written in the same transaction as the change it
 * describes (the outbox, ADR-012). `sequence` orders events within one stream.
 */
export const EVENT_STREAMS = ["workflow", "task", "agent"] as const;
export const eventStreamSchema = z.enum(EVENT_STREAMS);
export type EventStream = z.infer<typeof eventStreamSchema>;

/** ARCHITECTURE.md §9 event envelope, plus the stream, its sequence, and the affected entity. */
export const atlasEventSchema = z.strictObject({
  eventId: z.uuid(),
  eventType: z.string(),
  schemaVersion: z.number().int().positive(),
  stream: eventStreamSchema,
  sequence: z.number().int().nonnegative(),
  projectId: z.uuid(),
  occurredAt: z.iso.datetime(),
  actor: z.strictObject({ type: actorTypeSchema, id: z.string() }),
  correlationId: z.string().nullable(),
  /** Entity the event is about, so clients know what to re-fetch. */
  subject: z.strictObject({
    type: z.enum(["workflow", "task", "agent_run"]),
    id: z.uuid(),
  }),
  payload: z.record(z.string(), z.unknown()),
});
export type AtlasEvent = z.infer<typeof atlasEventSchema>;

/** `GET /projects/:projectId/events` (newest first). */
export const listEventsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** Socket.IO messages. Server → client events are notifications; clients re-fetch state. */
export const SOCKET_EVENTS = {
  /** Server → client: one `AtlasEvent`. */
  event: "atlas:event",
  /** Server → client: events may have been missed (e.g. publisher restart); re-fetch everything. */
  resync: "atlas:resync",
  /** Client → server: `{ projectId }` to receive that project's events (ack: `{ ok }`). */
  subscribe: "atlas:subscribe",
  unsubscribe: "atlas:unsubscribe",
} as const;

export const subscribeMessageSchema = z.strictObject({ projectId: z.uuid() });
