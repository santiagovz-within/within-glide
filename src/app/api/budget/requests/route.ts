import { after, NextRequest, NextResponse } from 'next/server';
import { budgetErrorResponse, getDailyBudget, requireBudgetUser } from '@/lib/dailyBudgetServer';
import { createAdminClient } from '@/lib/supabase/server';
import { deliverBudgetEmails } from '@/lib/budgetEmails';
export async function POST(request: NextRequest) {
  try {
    const { user, profile } = await requireBudgetUser();
    const body = await request.json().catch(() => null);
    if (typeof body?.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > 1000) {
      return NextResponse.json({ error: 'Please provide a reason of up to 1,000 characters.' }, { status: 400 });
    }
    if (!user.email) return NextResponse.json({ error: 'Your account needs an email address to request an extension.' }, { status: 400 });
    const budget = await getDailyBudget(user.id);
    if (body.day !== budget.day) return NextResponse.json({ error: 'Your daily budget has reset. Close this dialog and try again.' }, { status: 409 });
    if (budget.spentUsd + budget.reservedUsd < 200) return NextResponse.json({ error: 'Extensions are available after reaching your daily budget.' }, { status: 409 });
    const { error } = await createAdminClient().rpc('glide_request_budget', {
      p_user: user.id, p_reason: body.reason.trim(), p_email: user.email, p_name: profile.display_name,
    });
    if (error) throw error;
    after(() => deliverBudgetEmails(user.id));
    return NextResponse.json(await getDailyBudget(user.id));
  } catch (error) { return budgetErrorResponse(error) ?? NextResponse.json({ error: 'Could not send your request. Please try again.' }, { status: 503 }); }
}
