import { after, NextResponse } from 'next/server';
import { budgetErrorResponse, getDailyBudget, requireBudgetUser } from '@/lib/dailyBudgetServer';
import { reconcileBudget } from '@/lib/budgetedFal';
import { deliverBudgetEmails } from '@/lib/budgetEmails';
export async function GET() {
  try {
    const { user } = await requireBudgetUser();
    after(async () => { await Promise.allSettled([reconcileBudget(user.id), deliverBudgetEmails(user.id)]); });
    return NextResponse.json(await getDailyBudget(user.id), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return budgetErrorResponse(error) ?? NextResponse.json({ error: 'Could not load daily budget.' }, { status: 503 }); }
}
