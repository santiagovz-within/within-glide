import { budgetDay } from '@/lib/dailyBudget';
import { requireBudgetUser, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { isClientId, validateClient, FlowClientError } from '@/lib/flowClients';
import { NextRequest, NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';

const CAP_USD = 4;

interface UsageRow {
  cost_usd: number;
  request_count: number;
  usage_date: string;
}

export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const today = budgetDay(); // YYYY-MM-DD

    const { data, error } = await supabase
      .from('realtime_usage')
      .select('cost_usd, request_count, usage_date')
      .eq('user_id', user.id)
      .eq('usage_date', today)
      .maybeSingle();

    if (error) {
      console.error('[realtime/usage GET] Supabase error:', error.message);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const row = data as UsageRow | null;

    return NextResponse.json({
      costUsd: row ? Number(row.cost_usd) : 0,
      requestCount: row ? row.request_count : 0,
      capUsd: CAP_USD,
      date: today,
    });
  } catch (err) {
    const details = err instanceof Error ? err.message : String(err);
    console.error('[realtime/usage GET] Unexpected error:', details);
    return NextResponse.json({ error: 'Internal server error', details }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const { user } = await requireBudgetUser();
    const body = await request.json().catch(() => ({}));
    if (body.eventId !== undefined && !isClientId(body.eventId)) return NextResponse.json({ error: 'Invalid usage identifier.' }, { status: 400 });
    const db = createAdminClient();
    const clientId = body.clientId ? await validateClient(db, body.clientId) : null;
    const { data, error } = await db.rpc('glide_charge_realtime_tracked', {
      p_user: user.id, p_event: body.eventId ?? crypto.randomUUID(), p_client: clientId,
    });
    if (error || !data) throw error ?? new Error('No usage result');
    if (!data.allowed) return NextResponse.json({ ...data,
      code: data.realtimeCapped ? 'realtime_cap_exceeded' : 'daily_budget_exceeded',
      error: data.realtimeCapped ? 'Realtime daily limit reached. Resets at midnight CDMX.' : 'Your daily budget is exhausted.',
    }, { status: 402 });
    return NextResponse.json(data);
  } catch (error) {
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    return budgetErrorResponse(error) ?? NextResponse.json({ error: 'Could not reserve realtime budget. Please try again.' }, { status: 503 });
  }
}
