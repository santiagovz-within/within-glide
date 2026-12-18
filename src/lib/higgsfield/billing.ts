import 'server-only';

import { HiggsfieldAuthError } from './auth';
import { type CallTool, type Fields, HiggsfieldError, object } from './mcp';
import { reconcileHiggsfieldCredits, reserveHiggsfieldCredits } from './usage';

// Read explicit costs only. Account balances, limits and the user's request
// fields are never reliable evidence of what this particular job cost.
export function creditCost(response: Fields, quote = false): number | undefined {
  const data = object(response.data);
  const job = object(response.job ?? data.job);
  const results = response.results ?? data.results;
  const generation = object(response.generation ?? data.generation ?? (Array.isArray(results) ? results[0] : undefined));
  for (const source of [generation, response, data, job, object(response.result)]) {
    const cost = object(source.cost);
    const values = [object(source.payment).credits, source.cost_credits, source.credits_used, cost.credits_exact, cost.credits,
      ...(quote ? [source.estimated_credits, source.estimated_cost_credits, source.credits,
        object(source.estimated_cost).credits, source.cost, source.estimated_cost] : [])];
    for (const value of values) {
      const amount = typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : value;
      if (typeof amount === 'number' && amount >= 0 && amount <= 1_000_000_000) return amount;
    }
  }
}

// Once a provider accepts a job, losing a receipt must never cause a second
// paid submission. The original hold stays visible until reconciliation.
export async function recordCharge(userId: string, id: string, charge: number | 'release' | 'estimated') {
  for (let retry = 0; retry < 3; retry++) {
    try {
      await reconcileHiggsfieldCredits(userId, id, charge);
      return;
    } catch { /* Only retry the idempotent accounting write. */ }
  }
  console.error('Higgsfield credit reconciliation pending', { requestId: id });
}

type PaidRequest = {
  tool: 'generate_image' | 'generate_video' | 'execute_preset' | 'show_characters';
  args: Fields;
};

export async function submitBillable(
  call: CallTool, userId: string, id: string, operation: 'soul-2' | 'genjutsu' | 'character',
  estimate: number | undefined, request: PaidRequest | (() => Promise<PaidRequest>),
) {
  const reserved = await reserveHiggsfieldCredits(userId, id, operation, estimate || null);
  if (!reserved) throw new HiggsfieldError('Glide already recorded this request. Check its status before retrying.', 409);
  let submitting = false;
  let result: Fields;
  try {
    const { tool, args } = typeof request === 'function' ? await request() : request;
    submitting = true;
    result = await call(tool, args);
    // MCP explicitly guarantees no job was submitted for a billing choice.
    // Never replay the call or decide how to spend an allowance on a user's behalf.
    if (result.unlim_choice && !(Array.isArray(result.results) && result.results.length)) {
      throw new HiggsfieldError('Higgsfield needs a billing choice. Ask a Glide admin to select credits or the unlimited allowance in Higgsfield.', 409);
    }
  } catch (error) {
    const rejected = !submitting || error instanceof HiggsfieldAuthError
      || (error instanceof HiggsfieldError && error.status >= 400 && error.status < 500);
    await recordCharge(userId, id, rejected ? 'release' : 'estimated');
    throw error;
  }
  await recordCharge(userId, id, creditCost(result) ?? 'estimated');
  return result;
}
