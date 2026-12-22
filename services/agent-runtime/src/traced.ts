import { ATTR, SpanKind, atlasMetrics, withSpan } from "@atlas/observability";

import type { CodingRunRequest, CodingRunResult, CodingRuntime } from "./coding.js";
import { estimateCostUsd } from "./pricing.js";
import type {
  ModelProvider,
  StructuredGenerationRequest,
  StructuredGenerationResult,
} from "./provider.js";

/**
 * Tracing decorators (ADR-014). Every model call and coding run becomes a client span with
 * model, token, and stop-reason attributes — never prompt or response content — and feeds the
 * token and cost metrics.
 */
export function tracedProvider(provider: ModelProvider): ModelProvider {
  return {
    name: provider.name,
    capabilities: provider.capabilities,
    generateStructured: (request: StructuredGenerationRequest) =>
      withSpan(
        `model.call ${request.model}`,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            [ATTR.provider]: provider.name,
            [ATTR.model]: request.model,
            "gen_ai.request.max_tokens": request.maxOutputTokens,
            "atlas.effort": request.effort,
          },
        },
        async (span): Promise<StructuredGenerationResult> => {
          const result = await provider.generateStructured(request);
          const cost = estimateCostUsd(result.servedModel, result.usage);
          span.setAttributes({
            "gen_ai.response.model": result.servedModel,
            "gen_ai.response.finish_reason": result.stopReason,
            [ATTR.inputTokens]: result.usage.inputTokens,
            [ATTR.outputTokens]: result.usage.outputTokens,
            "atlas.fallback_used": result.fallbackUsed,
            ...(cost === null ? {} : { [ATTR.costUsd]: cost }),
          });
          atlasMetrics().modelUsage(provider.name, result.servedModel, result.usage, cost);
          return result;
        },
      ),
  };
}

export function tracedCodingRuntime(runtime: CodingRuntime): CodingRuntime {
  return {
    name: runtime.name,
    capabilities: runtime.capabilities,
    run: (request: CodingRunRequest) =>
      withSpan(
        `coding.run ${request.model}`,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            [ATTR.provider]: runtime.name,
            [ATTR.model]: request.model,
            "atlas.max_turns": request.maxTurns,
            ...(request.maxBudgetUsd === undefined
              ? {}
              : { "atlas.max_budget_usd": request.maxBudgetUsd }),
          },
        },
        async (span): Promise<CodingRunResult> => {
          const result = await runtime.run(request);
          span.setAttributes({
            "atlas.stop_reason": result.stopReason,
            [ATTR.inputTokens]: result.usage.inputTokens,
            [ATTR.outputTokens]: result.usage.outputTokens,
            ...(result.reportedCostUsd === null ? {} : { [ATTR.costUsd]: result.reportedCostUsd }),
          });
          atlasMetrics().modelUsage(
            runtime.name,
            request.model,
            result.usage,
            estimateCostUsd(request.model, result.usage) ?? result.reportedCostUsd,
          );
          return result;
        },
      ),
  };
}
