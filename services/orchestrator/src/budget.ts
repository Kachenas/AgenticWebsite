import { getProjectBudgetUsd, projectSpendUsd, type DbExecutor } from "@atlas/database";

/**
 * Model-spend budgets (ADR-014). One rule everywhere: before any agent work starts, the
 * project's estimated spend must be below its limit (the project's own `budget_usd`, else the
 * configured default). Coding runs are additionally capped at the smaller of the remaining
 * project budget and the agent's `limits.maxEstimatedCostUsd`. Exhaustion refuses new work with
 * `budget_exceeded` (HTTP 409); a planning workflow waits for a human to retry; nothing is
 * silently skipped.
 */

/** Spend fraction at which the office warns that a project is close to its budget. */
export const BUDGET_WARNING_FRACTION = 0.8;

export interface BudgetStatus {
  projectId: string;
  limitUsd: number;
  source: "project" | "default";
  spentUsd: number;
  remainingUsd: number;
  usedFraction: number;
  warning: boolean;
  exhausted: boolean;
}

export async function projectBudget(
  db: DbExecutor,
  projectId: string,
  defaultLimitUsd: number,
): Promise<BudgetStatus> {
  const [{ budgetUsd }, spentUsd] = await Promise.all([
    getProjectBudgetUsd(db, projectId),
    projectSpendUsd(db, projectId),
  ]);
  const limitUsd = budgetUsd ?? defaultLimitUsd;
  const usedFraction = limitUsd > 0 ? spentUsd / limitUsd : 1;
  return {
    projectId,
    limitUsd,
    source: budgetUsd === null ? "default" : "project",
    spentUsd,
    remainingUsd: Math.max(0, limitUsd - spentUsd),
    usedFraction,
    warning: usedFraction >= BUDGET_WARNING_FRACTION,
    exhausted: spentUsd >= limitUsd,
  };
}

export function budgetExceededMessage(status: BudgetStatus): string {
  return `Project model spend ($${status.spentUsd.toFixed(2)}) has reached its budget ($${status.limitUsd.toFixed(2)})`;
}

/** Spend allowed for one run: the remaining project budget, capped by the agent's limit. */
export function runAllowanceUsd(status: BudgetStatus, agentCapUsd: number | undefined): number {
  return Math.min(status.remainingUsd, agentCapUsd ?? Number.POSITIVE_INFINITY);
}
