import { after, NextResponse } from 'next/server';
import { budgetErrorResponse, requireBudgetUser } from '@/lib/dailyBudgetServer';
import { createAdminClient } from '@/lib/supabase/server';
import { deliverBudgetEmails } from '@/lib/budgetEmails';
export async function GET() {
  try {
    await requireBudgetUser(true);
    after(() => deliverBudgetEmails());
    const { data, error } = await createAdminClient().from('budget_extension_requests').select('*').order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    return NextResponse.json({ requests: data }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return budgetErrorResponse(error) ?? NextResponse.json({ error: 'Could not load budget requests.' }, { status: 503 }); }
}
