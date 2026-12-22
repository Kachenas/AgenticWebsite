import { z } from "zod";

/** Stable, machine-readable API error codes. */
export const API_ERROR_CODES = [
  "validation_error",
  "unauthorized",
  "forbidden",
  "rate_limited",
  "not_found",
  "conflict",
  "budget_exceeded",
  "service_unavailable",
  "internal_error",
] as const;
export const apiErrorCodeSchema = z.enum(API_ERROR_CODES);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;

/** Error response body returned by every API endpoint. Never contains stack traces or secrets. */
export const apiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: apiErrorCodeSchema,
    message: z.string(),
    requestId: z.string(),
    issues: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

export const DEPENDENCY_STATUSES = ["up", "down"] as const;

export const readinessSchema = z.strictObject({
  status: z.enum(["ready", "not_ready"]),
  checks: z.record(
    z.string(),
    z.strictObject({
      status: z.enum(DEPENDENCY_STATUSES),
      latencyMs: z.number().nonnegative(),
      error: z.string().optional(),
    }),
  ),
});
export type Readiness = z.infer<typeof readinessSchema>;
