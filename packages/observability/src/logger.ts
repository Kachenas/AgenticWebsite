import { trace } from "@opentelemetry/api";
import { pino, type DestinationStream, type Logger, type LoggerOptions } from "pino";

/**
 * Structured application logs (Pino, ARCHITECTURE.md §13). Every line written inside a span
 * carries `trace_id` and `span_id`, and known secret-bearing fields are redacted wherever they
 * appear (headers, bodies, nested objects). Never log tokens, keys, or passwords on purpose:
 * redaction is a safety net, not permission.
 */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
  "headers.authorization",
  "headers.cookie",
  "*.token",
  "*.accessToken",
  "*.access_token",
  "*.apiKey",
  "*.api_key",
  "*.password",
  "*.secret",
  "*.authorization",
  "*.cookie",
  "token",
  "accessToken",
  "apiKey",
  "password",
  "secret",
  "env.ATLAS_ACCESS_TOKEN",
  "env.ANTHROPIC_API_KEY",
  "env.LANGSMITH_API_KEY",
  "env.SESSION_SECRET",
];

export interface LoggerConfig {
  level?: string;
  name?: string;
  /** Extra fields on every line, e.g. `{ instanceId }`. */
  base?: Record<string, unknown>;
  /** Tests: capture output. */
  destination?: DestinationStream;
}

export function loggerOptions(config: LoggerConfig = {}): LoggerOptions {
  return {
    level: config.level ?? "info",
    ...(config.name ? { name: config.name } : {}),
    base: { pid: process.pid, ...(config.base ?? {}) },
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    mixin() {
      const spanContext = trace.getActiveSpan()?.spanContext();
      return spanContext ? { trace_id: spanContext.traceId, span_id: spanContext.spanId } : {};
    },
  };
}

export function createLogger(config: LoggerConfig = {}): Logger {
  return config.destination
    ? pino(loggerOptions(config), config.destination)
    : pino(loggerOptions(config));
}

export type { Logger };
