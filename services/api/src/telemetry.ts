import {
  ATTR,
  SpanKind,
  SpanStatusCode,
  context,
  contextFromTraceparent,
  markFailed,
  trace,
  type Span,
} from "@atlas/observability";
import type { FastifyInstance } from "fastify";

declare module "fastify" {
  interface FastifyRequest {
    /** Server span for this request (ADR-014). */
    span: Span | null;
  }
}

const PARAM_ATTRIBUTES: Record<string, string> = {
  projectId: ATTR.projectId,
  taskId: ATTR.taskId,
  workflowId: ATTR.workflowRunId,
  runId: ATTR.agentRunId,
};

/**
 * One server span per request (ADR-014). An incoming W3C `traceparent` is honoured, so a caller
 * can join its own trace; the trace id is returned as `x-trace-id`. The span becomes the active
 * context for the handler and everything it starts (workflow steps, agent runs, tool calls),
 * including work that continues after the response is sent.
 */
export function registerTracing(app: FastifyInstance): void {
  app.decorateRequest("span", null);

  app.addHook("onRequest", (request, reply, done) => {
    const header = request.headers["traceparent"];
    const parent = contextFromTraceparent(typeof header === "string" ? header : null);
    const span = trace.getTracer("atlas").startSpan(
      `${request.method} ${request.routeOptions.url ?? "unmatched"}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          [ATTR.httpMethod]: request.method,
          [ATTR.httpRoute]: request.routeOptions.url ?? "unmatched",
          [ATTR.correlationId]: request.correlationId,
          "atlas.request_id": request.id,
        },
      },
      parent,
    );
    request.span = span;
    void reply.header("x-trace-id", span.spanContext().traceId);
    done();
  });

  // Activate the span after the body is parsed, so the handler (and everything it awaits or
  // starts) runs inside it. Route params name the Atlas entities the request is about.
  app.addHook("preHandler", (request, _reply, done) => {
    const span = request.span;
    if (!span) {
      done();
      return;
    }
    const params = (request.params ?? {}) as Record<string, unknown>;
    for (const [param, attribute] of Object.entries(PARAM_ATTRIBUTES)) {
      const value = params[param];
      if (typeof value === "string") span.setAttribute(attribute, value);
    }
    context.with(trace.setSpan(context.active(), span), done);
  });

  // Only server faults mark the span failed; 4xx responses are the client's error (OTel
  // semantic conventions), recorded as the status code alone.
  app.addHook("onError", (request, _reply, error, done) => {
    const status = (error as { statusCode?: unknown }).statusCode;
    if (request.span && !(typeof status === "number" && status < 500))
      markFailed(request.span, error);
    done();
  });

  app.addHook("onResponse", (request, reply, done) => {
    const span = request.span;
    if (span) {
      span.setAttribute(ATTR.httpStatus, reply.statusCode);
      if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    }
    done();
  });
}
