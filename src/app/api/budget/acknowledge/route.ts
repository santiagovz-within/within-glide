import { NextRequest, NextResponse } from 'next/server';
import { budgetErrorResponse, getDailyBudget, requireBudgetUser } from '@/lib/dailyBudgetServer';
import { createAdminClient } from '@/lib/supabase/server';
export async function POST(request: NextRequest) {
  try {
    const { user } = await requireBudgetUser();
    const body = await request.json();
    const budget = await getDailyBudget(user.id);
    if (body.day !== budget.day) return NextResponse.json({ error: 'Your budget day has reset. Please try again.' }, { status: 409 });
    if (budget.spentUsd < 100) return NextResponse.json({ error: 'No warning to acknowledge.' }, { status: 409 });
    const { error } = await createAdminClient().from('daily_budget_days').upsert({ user_id: user.id, budget_day: budget.day,
      warning_acknowledged_at: new Date().toISOString() }, { onConflict: 'user_id,budget_day' });
    if (error) throw error;
    return NextResponse.json(await getDailyBudget(user.id));
  } catch (error) { return budgetErrorResponse(error) ?? NextResponse.json({ error: 'Could not save acknowledgment. Please try again.' }, { status: 503 }); }
}
