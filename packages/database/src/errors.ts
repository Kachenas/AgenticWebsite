/** PostgreSQL SQLSTATE codes Atlas maps to domain errors. */
export const PG_ERROR_CODES = {
  uniqueViolation: "23505",
  foreignKeyViolation: "23503",
  checkViolation: "23514",
  notNullViolation: "23502",
} as const;

export interface PgErrorDetails {
  code: string;
  constraint: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Extract SQLSTATE and constraint name from a `pg` error, including when Drizzle wraps it
 * (`DrizzleQueryError.cause`). Returns null for non-database errors.
 */
export function getPgErrorDetails(error: unknown): PgErrorDetails | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && isRecord(current); depth++) {
    const code = current["code"];
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      const constraint = current["constraint"];
      return { code, constraint: typeof constraint === "string" ? constraint : undefined };
    }
    current = current["cause"];
  }
  return null;
}
