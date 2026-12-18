import 'server-only';
import { createHash } from 'node:crypto';
import { BUDGET_WARNING_USD, BUDGET_TIME_ZONE, budgetMoney, type DailyBudget } from '@/lib/dailyBudget';
import { getDailyBudget } from '@/lib/dailyBudgetServer';

/** Only expose spending totals, never the private extension request or its reason. */
export function mcpBudgetStatus(userId: string, budget: DailyBudget) {
  return {
    status: 'available' as const,
    currency: 'USD', day: budget.day, resets_at: budget.resetsAt, time_zone: BUDGET_TIME_ZONE,
    spent_usd: budget.spentUsd, reserved_usd: budget.reservedUsd,
    limit_usd: budget.limitUsd, remaining_usd: budget.remainingUsd, capped: budget.capped,
    warning_threshold_usd: BUDGET_WARNING_USD,
    // A browser acknowledgment doesn't establish that the notice was seen in Claude.
    // Keep the notice stable for retries/polls without mutating shared acknowledgment state.
    warning: budget.spentUsd >= BUDGET_WARNING_USD ? {
      id: `daily-budget-warning:${createHash('sha256').update(`${userId}:${budget.day}`).digest('hex').slice(0, 24)}`,
      code: 'daily_budget_warning',
      message: `You've reached the ${budgetMoney(BUDGET_WARNING_USD)} daily spending warning in Glide. You've spent ${budgetMoney(budget.spentUsd)} today across Glide and Claude. Your daily limit is ${budgetMoney(budget.limitUsd)}, with ${budgetMoney(budget.remainingUsd)} remaining after ${budgetMoney(budget.reservedUsd)} reserved for ongoing generations. Your budget resets at midnight in Mexico City.`,
      instruction: 'Tell the user this budget warning now unless you already showed this warning ID in this conversation. Do not repeat it on every job poll. This warning alone does not stop requested work; the server enforces the remaining budget. Continue checking jobs that have already started.',
    } : null,
  };
}

/** A reporting outage must not hide an accepted job or suggest submitting it again. */
export async function readMcpBudget(userId: string) {
  try {
    return mcpBudgetStatus(userId, await getDailyBudget(userId));
  } catch {
    console.error('[mcp] Could not read budget notice');
    return {
      status: 'unavailable' as const,
      message: 'Current budget totals are unavailable. The tool result is still valid and generation budget enforcement still applies. Do not resubmit an accepted job or infer that spending is below the warning threshold.',
    };
  }
}
