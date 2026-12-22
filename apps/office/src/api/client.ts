import { apiErrorSchema } from "@atlas/contracts";
import type { z } from "zod";

/** API failure with the server's stable code and safe message. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message);
  }
}

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

/** Notified on 401 so the app can return to sign-in. */
export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

export const API_BASE = "/api";

/**
 * Call the API through the same-origin proxy. Responses are validated with the shared Zod
 * contracts, so malformed or unexpected data never reaches the UI unchecked.
 */
export async function request<T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  schema: z.ZodType<T> | null,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 401 && !path.startsWith("/auth/")) {
    for (const listener of unauthorizedListeners) listener();
  }
  const text = await response.text();
  const json: unknown = text.length > 0 ? JSON.parse(text) : null;
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(json);
    if (parsed.success) {
      const { code, message, issues } = parsed.data.error;
      throw new ApiError(response.status, code, message, issues ?? []);
    }
    throw new ApiError(
      response.status,
      "internal_error",
      `Request failed (${String(response.status)})`,
    );
  }
  return schema ? schema.parse(json) : (undefined as T);
}
