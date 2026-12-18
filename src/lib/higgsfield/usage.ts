import 'server-only';

import { createAdminClient } from '@/lib/supabase/server';
import { HiggsfieldError } from './mcp';

type CreditOperation = 'soul-2' | 'genjutsu' | 'character';
interface Totals {
  /** Priced total, including pending reservations and estimated charges. */
  used: number;
  reserved: number;
  estimated: number;
  /** Unpriced request count. Never treat an absent quote as free usage. */
  unknown: number;
}

export interface HiggsfieldUsage extends Totals {
  day: string;
  resetAt: string;
  limit: number | null;
  remaining: number | null;
  isAdmin: boolean;
  users?: (Totals & { userId: string; name: string })[];
}

const MAX_CREDITS = 1_000_000_000;
const unavailable = () => new HiggsfieldError('Glide could not verify Higgsfield credit usage. Please try again.', 503);
const validAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_CREDITS;

async function rpc(name: string, fields: Record<string, unknown>, nullable = false): Promise<unknown> {
  try {
    const { data, error } = await createAdminClient().rpc(name, fields);
    if (!error && (data != null || (nullable && data === null))) return data;
  } catch { /* Keep database and connection details out of user-facing errors. */ }
  throw unavailable();
}

export async function getHiggsfieldUsage(userId: string, includeUsers = false): Promise<HiggsfieldUsage> {
  return await rpc('glide_higgsfield_usage', { p_user: userId, p_include_users: includeUsers }) as HiggsfieldUsage;
}

export async function setHiggsfieldLimit(adminId: string, limit: unknown): Promise<HiggsfieldUsage> {
  if (limit !== null && (!validAmount(limit) || Math.round(limit * 10_000) / 10_000 !== limit)) {
    throw new HiggsfieldError('Enter a daily limit from 0 to 1,000,000,000 with up to four decimal places, or choose no limit.');
  }
  return await rpc('glide_set_higgsfield_limit', { p_admin: adminId, p_limit: limit }) as HiggsfieldUsage;
}

/** Only the caller receiving true may submit a paid tool call for this ID. */
export async function reserveHiggsfieldCredits(
  userId: string, id: string, operation: CreditOperation, estimate: number | null,
): Promise<boolean> {
  if (estimate !== null && (!validAmount(estimate) || estimate === 0)) throw unavailable();
  // Avoid rounding an exactly representable credit quote up a second time
  // because its intermediate binary product is just above an integer.
  const rounded = estimate === null ? null : Math.round(estimate * 10_000) / 10_000;
  const result = await rpc('glide_reserve_higgsfield_credits', {
    p_user: userId, p_id: id, p_operation: operation,
    p_estimate: estimate !== null && rounded !== estimate ? Math.ceil(estimate * 10_000) / 10_000 : estimate,
  });
  switch (result) {
    case 'reserved': return true;
    case 'duplicate': return false;
    case 'conflict': throw new HiggsfieldError('This request ID is already in use.', 409);
    case 'paused': throw new HiggsfieldError('An admin has paused Higgsfield spending.', 402);
    case 'unpriced': throw new HiggsfieldError('A credit estimate is required while a daily Higgsfield limit is active.', 402);
    case 'unknown_usage': throw new HiggsfieldError('Some of today’s Higgsfield usage is unpriced. Wait for the charge or the daily reset.', 402);
    case 'exceeded': throw new HiggsfieldError('This request exceeds your remaining daily Higgsfield credits.', 402);
    default: throw unavailable();
  }
}

/** Keep the estimate on ambiguous submissions. Release only a definite rejection or pre-submit failure. */
export async function reconcileHiggsfieldCredits(
  userId: string, id: string, actual: number | 'release' | 'estimated',
): Promise<void> {
  if (actual !== 'release' && actual !== 'estimated' && !validAmount(actual)) throw unavailable();
  await rpc('glide_reconcile_higgsfield_credits', {
    p_user: userId, p_id: id,
    p_status: typeof actual === 'number' ? 'settled' : actual === 'release' ? 'released' : 'estimated',
    p_actual: typeof actual === 'number' ? Math.round(actual * 10_000) / 10_000 : null,
  });
}

const validJob = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value);

/** Idempotent private binding. Never resubmit the provider job if this write fails. */
export async function bindHiggsfieldJob(userId: string, id: string, jobId: string): Promise<void> {
  if (!validJob(jobId)) throw unavailable();
  const bound = await rpc('glide_bind_higgsfield_job', { p_user: userId, p_id: id, p_job_id: jobId });
  if (bound !== true) throw new HiggsfieldError('Glide could not save this job. Ask a Glide admin to check Higgsfield Assets before retrying.', 503);
}

export async function getOwnedHiggsfieldJob(userId: string, id: string): Promise<string | null> {
  const value = await rpc('glide_owned_higgsfield_job', { p_user: userId, p_id: id }, true);
  if (value !== null && !validJob(value)) throw unavailable();
  return value;
}
