import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createAdminClient } from '@/lib/supabase/server';
import { FlowClientError, isClientId, requireGenerationClient } from '@/lib/flowClients';

export interface FalUsageContext {
  sourceType: string;
  sourceId?: string | null;
  nodeId?: string | null;
  operation: string;
  /** Only internal media processing supplies a stored object reference. */
  mediaRef?: string;
}

/** Brand is resolved on the server and snapshotted before paying the provider. */
export async function resolveFalUsage(userId: string, context: FalUsageContext) {
  const db = createAdminClient();
  let clientId: string | null = null;
  let { sourceType, sourceId, nodeId } = context;
  if (sourceType === 'media') {
    if (!context.mediaRef?.startsWith(`gcs:${userId}/`) && !context.mediaRef?.startsWith(`gcs:refs/${userId}/`)) {
      throw new FlowClientError('Cannot attribute this media request.', 400);
    }
    // New media is uploaded before media_url is saved. Our generated object
    // paths contain the generation UUID; use it while that row is pending.
    const generationId = context.mediaRef.slice(4).split('/')[1]?.split('.')[0];
    let query = db.from('generations').select('client_id,source_type,source_id,node_id').eq('user_id', userId);
    query = isClientId(generationId) ? query.eq('id', generationId) : query.eq('media_url', context.mediaRef);
    const { data, error } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw new FlowClientError('Could not load media billing attribution.', 503);
    if (data) {
      clientId = data.client_id;
      sourceType = data.source_type;
      sourceId = data.source_id;
      nodeId = data.node_id;
    }
    // User uploads without a flow remain explicitly unassigned, never attributed
    // to whichever flow the user happens to have open later.
  } else {
    clientId = await requireGenerationClient(db, userId, { sourceType, sourceId });
  }
  if (!/^[a-z0-9-]{1,64}$/.test(context.operation)) throw new Error('Invalid FAL operation.');
  return { client_id: clientId, source_type: sourceType, source_id: sourceId ?? null,
    node_id: typeof nodeId === 'string' ? nodeId.slice(0, 256) : null,
    operation: context.operation, media_ref: context.mediaRef ?? null };
}

export async function stampFalUsage(id: string, userId: string, attribution: Awaited<ReturnType<typeof resolveFalUsage>>) {
  const { data, error } = await createAdminClient().from('daily_budget_ledger').update(attribution)
    .eq('id', id).eq('user_id', userId).is('operation', null).select('id').single();
  if (error || !data) throw new Error('Could not save FAL usage attribution. No request was submitted.');
}

export async function bindFalRequest(id: string, userId: string, requestId: string) {
  const { error } = await createAdminClient().rpc('glide_bind_fal_request', {
    p_id: id, p_user: userId, p_request: requestId,
  });
  if (error) throw new Error('Could not associate FAL usage with its provider request.');
}

function callbackToken(id: string) {
  const secret = process.env.FAL_USAGE_SIGNING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new Error('FAL usage signing is not configured.');
  return createHmac('sha256', secret).update(`fal-usage:v1:${id}`).digest();
}
export function verifyFalUsageCallback(id: string, token: string) {
  if (!isClientId(id) || !/^[\w-]{43}$/.test(token)) return false;
  const supplied = Buffer.from(token, 'base64url');
  const expected = callbackToken(id);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
export function falUsageWebhookUrl(id: string): string | undefined {
  // Local inference is accounted through result polling; fal cannot call localhost.
  const base = process.env.FAL_USAGE_WEBHOOK_ORIGIN || process.env.NEXT_PUBLIC_APP_URL
    || (process.env.NODE_ENV === 'production' ? 'https://within-glide-172589878467.us-central1.run.app' : undefined);
  if (!base) return undefined;
  const url = new URL('/api/fal/usage-webhook', base);
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return undefined;
  if (url.protocol !== 'https:') throw new Error('FAL usage callbacks require HTTPS.');
  url.searchParams.set('usage', id);
  url.searchParams.set('token', callbackToken(id).toString('base64url'));
  return url.toString();
}
