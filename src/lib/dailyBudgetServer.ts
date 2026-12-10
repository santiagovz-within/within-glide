import 'server-only';
import { NextResponse } from 'next/server';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import type { DailyBudget } from '@/lib/dailyBudget';

export class DailyBudgetError extends Error {
  constructor(message: string, public status = 402, public budget?: DailyBudget) { super(message); }
}
export function budgetErrorResponse(error: unknown): NextResponse | null {
  if (!(error instanceof DailyBudgetError)) return null;
  return NextResponse.json({ error: error.message, code: error.status === 402 ? 'daily_budget_exceeded' : 'budget_unavailable', budget: error.budget },
    { status: error.status, headers: { 'Cache-Control': 'no-store' } });
}
export async function getDailyBudget(userId: string): Promise<DailyBudget> {
  const { data, error } = await createAdminClient().rpc('glide_budget_state', { p_user: userId });
  if (error || !data) {
    console.error('[budget] Could not read daily usage:', error?.message);
    throw new DailyBudgetError('We couldn’t check your daily budget. Please try again.', 503);
  }
  return data as DailyBudget;
}
export async function assertDailyBudget(userId: string) {
  const db = createAdminClient();
  const { data: profile, error } = await db.from('profiles').select('approved').eq('id', userId).single();
  if (error) throw new DailyBudgetError('We couldn’t check your account. Please try again.', 503);
  if (!profile?.approved) throw new DailyBudgetError('Your account is awaiting approval.', 403);
  const budget = await getDailyBudget(userId);
  if (budget.remainingUsd <= 0) throw new DailyBudgetError(budget.capped
    ? 'You’ve reached your daily budget. Ask for an extension or return after midnight in CDMX.'
    : 'Your remaining budget is reserved for ongoing generations. Wait for them to finish.', 402, budget);
  return budget;
}
export async function reserveDailyBudget(userId: string, endpoint: string, amount: number, unitPrice?: number) {
  const id = crypto.randomUUID();
  const { data, error } = await createAdminClient().rpc('glide_reserve_budget', {
    p_user: userId, p_id: id, p_endpoint: endpoint, p_amount: amount, p_unit_price: unitPrice ?? null,
  });
  if (error || !data) {
    console.error('[budget] Could not reserve budget:', error?.message);
    throw new DailyBudgetError('We couldn’t reserve budget for this generation. Please try again.', 503);
  }
  if (!data.allowed) throw new DailyBudgetError('This generation exceeds your available daily budget.', 402, data.budget);
  return id;
}
export async function requireBudgetUser(admin = false) {
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) throw new DailyBudgetError('Unauthorized', 401);
  const { data: profile, error } = await db.from('profiles').select('approved, is_admin, display_name').eq('id', user.id).single();
  if (error) throw new DailyBudgetError('Could not verify your account.', 503);
  if (!profile?.approved || (admin && !profile.is_admin)) throw new DailyBudgetError(admin ? 'Admins only' : 'Account awaiting approval', 403);
  return { user, profile };
}
