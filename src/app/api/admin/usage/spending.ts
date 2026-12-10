import type { SupabaseClient } from '@supabase/supabase-js';
import { generationCost, recordedCost, spendingWindow, type SpendingDay, type SpendingPeriod, type UserSpendingData } from '@/lib/adminSpending';

export async function getUserSpending(supabase: SupabaseClient, period: SpendingPeriod, selection?: string): Promise<UserSpendingData> {
  const asOf = new Date();
  const { start, end } = spendingWindow(period, asOf, selection);
  const clientCosts = new Map<string, { costUsd: number; generations: number; flowIds: Set<string>; unpricedGenerations: number }>();
  let unassignedCostUsd = 0;
  let unassignedGenerations = 0;
  const costs = new Map<string, number>();
  const days = new Map<string, SpendingDay>();
  const getDay = (date: string) => {
    if (!days.has(date)) days.set(date, { date, costUsd: 0, unpricedGenerations: 0 });
    return days.get(date)!;
  };
  let unpricedGenerations = 0;
  const unpricedUsers = new Map<string, number>();
  const addCost = (userId: string, cost: number, date: string) => {
    costs.set(userId, (costs.get(userId) ?? 0) + cost);
    getDay(date).costUsd += cost;
  };
  const batch = 1000;

  type SpendRow = { client_id: string | null; source_id: string | null; user_id: string; created_at: string };
  const addRecord = (row: SpendRow, cost: number | null) => {
    if (row.client_id) {
      const entry = clientCosts.get(row.client_id) ?? { costUsd: 0, generations: 0, flowIds: new Set<string>(), unpricedGenerations: 0 };
      entry.generations++;
      if (row.source_id) entry.flowIds.add(row.source_id);
      if (cost === null) entry.unpricedGenerations++;
      else entry.costUsd += cost;
      clientCosts.set(row.client_id, entry);
    } else {
      unassignedGenerations++;
      unassignedCostUsd += cost ?? 0;
    }
    const date = new Date(row.created_at).toISOString().slice(0, 10);
    if (cost === null) {
      unpricedGenerations++;
      unpricedUsers.set(row.user_id, (unpricedUsers.get(row.user_id) ?? 0) + 1);
      getDay(date).unpricedGenerations++;
    } else addCost(row.user_id, cost, date);
  };
  // The request ledger is authoritative, even when there is no output row
  // (SAM, previews, interrupted submissions) or one request produced many outputs.
  for (let from = 0; ; ) {
    let query = supabase.from('daily_budget_ledger')
      .select('id,user_id,client_id,source_id,created_at,cost_usd,status,provider_request_id')
      .lt('created_at', end).order('created_at', { ascending: true }).order('id', { ascending: true })
      .range(from, from + batch - 1);
    if (start) query = query.gte('created_at', start);
    const { data, error } = await query;
    if (error) throw error; // Do not silently show incomplete financial totals.
    for (const row of data) {
      if (row.status === 'failed' && !Number(row.cost_usd)) continue;
      addRecord(row, recordedCost(row.cost_usd));
    }
    if (!data.length) break;
    from += data.length;
  }

  // Billing columns are optional on older deployments; parameters hold the
  // same recorded charge as a fallback. Never count both representations.
  let hasBillingColumn = true;
  for (let from = 0; ; ) {
    let query = supabase.from('generations')
      .select(hasBillingColumn
        ? 'id, fal_request_id, user_id, client_id, source_id, created_at, fal_cost_usd, billing:parameters->falBilling'
        : 'id, fal_request_id, user_id, client_id, source_id, created_at, billing:parameters->falBilling')
      .eq('status', 'completed')
      .lt('created_at', end)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + batch - 1);
    if (start) query = query.gte('created_at', start);
    const { data, error } = await query;
    if (error) {
      if (hasBillingColumn && ['42703', 'PGRST204'].includes(error.code) && error.message.includes('fal_cost_usd')) {
        hasBillingColumn = false;
        continue;
      }
      throw error;
    }
    const rows = data as unknown as { client_id: string | null; source_id: string | null; user_id: string; created_at: string; fal_request_id?: string; fal_cost_usd?: unknown; billing?: unknown }[];
    const requestIds = [...new Set(rows.flatMap(row => row.fal_request_id ? [row.fal_request_id] : []))];
    const tracked = new Set<string>();
    // Search outside the report window too: a job submitted yesterday and saved
    // today belongs to yesterday's ledger, not to both reporting days.
    for (let offset = 0; offset < requestIds.length; offset += 100) {
      const { data: requests, error: usageError } = await supabase.from('daily_budget_ledger')
        .select('provider_request_id').in('provider_request_id', requestIds.slice(offset, offset + 100));
      if (usageError) throw usageError;
      for (const item of requests) tracked.add(item.provider_request_id);
    }
    for (const row of rows) {
      if (row.fal_request_id && tracked.has(row.fal_request_id)) continue;
      addRecord(row, generationCost(row));
    }
    // Advance by actual rows returned to respect lower PostgREST row limits.
    if (rows.length === 0) break;
    from += rows.length;
  }

  for (let from = 0; ; ) {
    let query = supabase.from('realtime_usage_events').select('id,user_id,client_id,created_at,cost_usd')
      .lt('created_at', end).order('created_at').order('id').range(from, from + batch - 1);
    if (start) query = query.gte('created_at', start);
    const { data, error } = await query;
    if (error) throw error;
    for (const row of data) addRecord({ ...row, source_id: null }, recordedCost(row.cost_usd));
    if (!data.length) break;
    from += data.length;
  }

  for (let from = 0; ; ) {
    let query = supabase.from('realtime_usage_legacy')
      .select('user_id, usage_date, cost_usd')
      .lte('usage_date', new Date(Date.parse(end) - 1).toISOString().slice(0, 10))
      .order('usage_date', { ascending: true })
      .order('user_id', { ascending: true })
      .range(from, from + batch - 1);
    if (start) query = query.gte('usage_date', start.slice(0, 10));
    const { data, error } = await query;
    if (error) throw error;
    for (const row of data) {
      const cost = recordedCost(row.cost_usd);
      if (cost !== null) { addCost(row.user_id, cost, row.usage_date); unassignedCostUsd += cost; }
    }
    if (data.length === 0) break;
    from += data.length;
  }

  const userIds = [...new Set([...costs.keys(), ...unpricedUsers.keys()])];
  const names = new Map<string, string>();
  // Keep profile lookups below URL/row limits as the user base grows.
  for (let from = 0; from < userIds.length; from += 100) {
    const { data, error } = await supabase.from('profiles')
      .select('id, username, display_name')
      .in('id', userIds.slice(from, from + 100));
    if (error) throw error;
    for (const profile of data) names.set(profile.id, profile.display_name || profile.username);
  }

  const users = userIds.map(userId => ({
    userId,
    username: names.get(userId) || userId.slice(0, 8),
    costUsd: costs.get(userId) ?? 0,
    ...(unpricedUsers.has(userId) ? { unpricedRequests: unpricedUsers.get(userId)! } : {}),
  })).filter(user => user.costUsd > 0 || user.unpricedRequests)
    .sort((a, b) => b.costUsd - a.costUsd || a.username.localeCompare(b.username) || a.userId.localeCompare(b.userId));

  const clientIds = [...clientCosts.keys()];
  const clientNames = new Map<string, string>();
  for (let from = 0; from < clientIds.length; from += 100) {
    const { data, error } = await supabase.from('clients').select('id, name').in('id', clientIds.slice(from, from + 100));
    if (error) throw error;
    for (const client of data) clientNames.set(client.id, client.name);
  }
  const clients = clientIds.map(clientId => {
    const entry = clientCosts.get(clientId)!;
    return { clientId, name: clientNames.get(clientId) ?? 'Unknown client', costUsd: entry.costUsd,
      generations: entry.generations, workflows: entry.flowIds.size, unpricedGenerations: entry.unpricedGenerations };
  }).sort((a, b) => b.costUsd - a.costUsd || a.name.localeCompare(b.name));

  return { period, start, end, asOf: asOf.toISOString(),
    dailySpend: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    users, clients, unassignedCostUsd, unassignedGenerations, unpricedGenerations, totalCostUsd: users.reduce((sum, user) => sum + user.costUsd, 0) };
}
