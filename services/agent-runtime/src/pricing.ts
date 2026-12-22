import type { TokenUsage } from "./provider.js";

/**
 * Versioned list prices used for cost *estimates* (ARCHITECTURE.md §8.1 `model_usage.pricing_version`).
 * Source: Anthropic first-party API prices as of 2026-11-03. Estimates only: they ignore
 * discounts, batch pricing, and long-context tiers. Update the version when prices change.
 */
export const PRICING_VERSION = "anthropic-2026-11-03";

interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  /** 5-minute cache writes are billed at 1.25x input. */
  cacheWritePerMTok: number;
}

const price = (input: number, output: number, cacheRead: number): ModelPrice => ({
  inputPerMTok: input,
  outputPerMTok: output,
  cacheReadPerMTok: cacheRead,
  cacheWritePerMTok: input * 1.25,
});

const PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-fable-5-2": price(8, 40, 0.2),
  "claude-opus-5-5": price(4, 20, 0.2),
  "claude-opus-5": price(5, 25, 0.5),
  "claude-opus-4-8": price(5, 25, 0.5),
  "claude-sonnet-5-5": price(2, 10, 0.1),
  "claude-sonnet-5": price(2, 10, 0.2),
  "claude-haiku-5-5": price(0.1, 0.5, 0.01),
};

/** Estimated USD cost, or null when the model has no known price. Thinking tokens bill as output. */
export function estimateCostUsd(model: string, usage: TokenUsage): number | null {
  const p = PRICES[model];
  if (!p) return null;
  const cost =
    (usage.inputTokens * p.inputPerMTok +
      usage.outputTokens * p.outputPerMTok +
      usage.cacheReadTokens * p.cacheReadPerMTok +
      usage.cacheWriteTokens * p.cacheWritePerMTok) /
    1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
