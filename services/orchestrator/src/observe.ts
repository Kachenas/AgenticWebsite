import { getAgentRun, type AgentRunRow, type AtlasDatabase } from "@atlas/database";
import { ATTR, SpanStatusCode, atlasMetrics, withSpan } from "@atlas/observability";

/**
 * Wrap a background agent run (developer, QA) in an `agent.run <agent>` span and record its
 * outcome metrics once it ends (ADR-014). Runs started by an API request are children of that
 * request's span, so the trace reaches from the request down to every tool call.
 */
export function observeRun(
  db: AtlasDatabase,
  run: AgentRunRow,
  agentKey: string,
  component: string,
  work: () => Promise<void>,
): Promise<void> {
  return withSpan(
    `agent.run ${agentKey}`,
    {
      attributes: {
        [ATTR.agentKey]: agentKey,
        [ATTR.agentRunId]: run.id,
        [ATTR.projectId]: run.projectId,
        [ATTR.taskId]: run.taskId ?? undefined,
        [ATTR.correlationId]: run.correlationId ?? undefined,
        [ATTR.component]: component,
      },
    },
    async (span) => {
      await work();
      const final = await getAgentRun(db, run.id).catch(() => null);
      if (!final) return;
      span.setAttribute(ATTR.status, final.status);
      if (final.outcome) span.setAttribute(ATTR.outcome, final.outcome);
      if (final.status === "failed") {
        span.setStatus({ code: SpanStatusCode.ERROR, message: final.error?.message ?? "failed" });
        if (final.error) span.setAttribute("atlas.failure_class", final.error.failureClass);
      }
      const duration =
        final.startedAt && final.endedAt
          ? final.endedAt.getTime() - final.startedAt.getTime()
          : null;
      atlasMetrics().agentRun(agentKey, final.status, duration);
    },
  );
}
