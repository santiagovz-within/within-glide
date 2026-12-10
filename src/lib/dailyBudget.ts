export const DAILY_BUDGET_USD = 200;
export const BUDGET_WARNING_USD = 100;
export const BUDGET_TIME_ZONE = 'America/Mexico_City';

export interface BudgetRequest {
  id: string;
  user_id: string;
  budget_day: string;
  email: string;
  display_name: string | null;
  reason: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  additional_usd: number | null;
  created_at: string;
  decided_at: string | null;
}

export interface DailyBudget {
  day: string;
  resetsAt: string;
  spentUsd: number;
  reservedUsd: number;
  limitUsd: number;
  remainingUsd: number;
  warningAcknowledged: boolean;
  capped: boolean;
  request: BudgetRequest | null;
}

export function budgetDay(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: BUDGET_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function budgetMoney(value: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
}

export function approvedBudgetAmount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100_000) return null;
  const cents = Math.round(value * 100);
  return Math.abs(cents / 100 - value) < 1e-8 ? cents / 100 : null;
}
