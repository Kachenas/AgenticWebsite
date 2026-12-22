import { SOCKET_EVENTS, subscribeMessageSchema, type AtlasEvent } from "@atlas/contracts";
import type { FastifyInstance } from "fastify";
import { Server } from "socket.io";

import type { Authenticator } from "../auth.js";

/**
 * Socket.IO gateway (ADR-012). Authenticated sockets join `all` (dashboard-wide notifications)
 * and may subscribe to `project:<id>` rooms. Messages are notifications only: they carry the
 * event envelope, and clients re-fetch authoritative state through the API.
 */
export class RealtimeGateway {
  readonly io: Server;

  constructor(
    app: FastifyInstance,
    auth: Authenticator,
    options: { allowedOrigins: readonly string[] },
  ) {
    this.io = new Server(app.server, {
      path: "/socket.io",
      serveClient: false,
      cors: { origin: [...options.allowedOrigins], credentials: true },
      // Small, frequent notifications only.
      maxHttpBufferSize: 16 * 1024,
    });

    // Same credentials as HTTP: the session cookie (office) or the access token (scripts).
    this.io.use((socket, next) => {
      const { headers } = socket.handshake;
      const handshakeAuth = socket.handshake.auth as { token?: unknown };
      const user = auth.authenticateHandshake(
        {
          cookie: typeof headers.cookie === "string" ? headers.cookie : undefined,
          origin: typeof headers.origin === "string" ? headers.origin : undefined,
        },
        handshakeAuth.token,
      );
      if (!user) {
        next(new Error("unauthorized"));
        return;
      }
      socket.data = { user };
      next();
    });

    this.io.on("connection", (socket) => {
      void socket.join("all");
      socket.on(
        SOCKET_EVENTS.subscribe,
        (message: unknown, ack?: (reply: { ok: boolean }) => void) => {
          const parsed = subscribeMessageSchema.safeParse(message);
          if (parsed.success) void socket.join(`project:${parsed.data.projectId}`);
          if (typeof ack === "function") ack({ ok: parsed.success });
        },
      );
      socket.on(SOCKET_EVENTS.unsubscribe, (message: unknown) => {
        const parsed = subscribeMessageSchema.safeParse(message);
        if (parsed.success) void socket.leave(`project:${parsed.data.projectId}`);
      });
    });
  }

  publish(event: AtlasEvent): void {
    this.io.to("all").to(`project:${event.projectId}`).emit(SOCKET_EVENTS.event, event);
  }

  resync(): void {
    this.io.to("all").emit(SOCKET_EVENTS.resync, { at: new Date().toISOString() });
  }

  async close(): Promise<void> {
    await this.io.close();
  }
}
