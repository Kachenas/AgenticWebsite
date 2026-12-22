import type { ApiError, ApiErrorCode } from "@atlas/contracts";
import type { z } from "zod";

type Issue = NonNullable<ApiError["error"]["issues"]>[number];

/** An error with a safe, client-facing message and a stable code. */
export class HttpError extends Error {
  override readonly name = "HttpError";

  constructor(
    readonly statusCode: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly issues?: Issue[],
  ) {
    super(message);
  }
}

export function notFound(message: string): HttpError {
  return new HttpError(404, "not_found", message);
}

export function conflict(message: string): HttpError {
  return new HttpError(409, "conflict", message);
}

export function budgetExceeded(message: string): HttpError {
  return new HttpError(409, "budget_exceeded", message);
}

export function badRequest(
  message: string,
  issues?: { path: string; message: string }[],
): HttpError {
  return new HttpError(400, "validation_error", message, issues);
}

/** Parse untrusted input with a Zod schema, throwing a 400 with field-level issues on failure. */
export function parseOrThrow<TSchema extends z.ZodType>(
  schema: TSchema,
  data: unknown,
  location: "body" | "params" | "query",
): z.infer<TSchema> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;

  const issues = result.error.issues.map((issue) => ({
    path: [location, ...issue.path.map(String)].join("."),
    message: issue.message,
  }));
  throw new HttpError(400, "validation_error", `Invalid request ${location}`, issues);
}
