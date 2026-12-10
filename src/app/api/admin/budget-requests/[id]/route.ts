import { after, NextRequest, NextResponse } from 'next/server';
import { budgetErrorResponse, getDailyBudget, requireBudgetUser } from '@/lib/dailyBudgetServer';
import { createAdminClient } from '@/lib/supabase/server';
import { approvedBudgetAmount } from '@/lib/dailyBudget';
import { deliverBudgetEmails } from '@/lib/budgetEmails';
type Context = { params: Promise<{ id: string }> };
export async function GET(_request: NextRequest, context: Context) {
  try {
    await requireBudgetUser(true);
    const { id } = await context.params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
    const { data, error } = await createAdminClient().from('budget_extension_requests').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
    return NextResponse.json({ request: data, budget: await getDailyBudget(data.user_id) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return budgetErrorResponse(error) ?? NextResponse.json({ error: 'Could not load this request.' }, { status: 503 }); }
}
export async function PATCH(request: NextRequest, context: Context) {
  try {
    const { user } = await requireBudgetUser(true);
    const { id } = await context.params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
    const body = await request.json().catch(() => null);
    if (!['approved', 'denied'].includes(body?.decision) || (body.decision === 'approved' && approvedBudgetAmount(body.amount) === null)) {
      return NextResponse.json({ error: 'Choose a decision and a positive USD amount with at most two decimal places (maximum $100,000).' }, { status: 400 });
    }
    const { data, error } = await createAdminClient().rpc('glide_decide_budget', {
      p_request: id, p_admin: user.id, p_decision: body.decision, p_amount: body.decision === 'approved' ? body.amount : null,
    });
    if (error) throw error;
    after(() => deliverBudgetEmails(data.user_id));
    return NextResponse.json({ request: data, budget: await getDailyBudget(data.user_id) });
  } catch (error) { return budgetErrorResponse(error) ?? NextResponse.json({ error: 'Could not save your decision. Please try again.' }, { status: 503 }); }
}
