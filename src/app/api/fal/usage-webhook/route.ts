import { NextRequest, NextResponse } from 'next/server';
import { ApiError, fal } from '@fal-ai/client';
import { createAdminClient } from '@/lib/supabase/server';
import { bindFalRequest, verifyFalUsageCallback } from '@/lib/falUsage';
import { verifyFalWebhook } from '@/lib/falWebhookVerification';
import { fetchFalQueueResult } from '@/lib/falResult';
import { NARRATION_MODELS } from '@/lib/api/narration';
import { isClientId } from '@/lib/flowClients';

fal.config({ credentials: process.env.FAL_KEY });

/** Completion accounting is independent of browser polling and output storage.
 * Both the per-reservation token and fal's signature are required: a genuine
 * callback for another request must not be attachable to a different user. */
export async function POST(request: NextRequest) {
  try {
    const id = request.nextUrl.searchParams.get('usage') ?? '';
    if (!verifyFalUsageCallback(id, request.nextUrl.searchParams.get('token') ?? '')) return new NextResponse(null, { status: 401 });
    const limit = 8 * 1024 * 1024;
    if (Number(request.headers.get('content-length')) > limit) return new NextResponse(null, { status: 413 });
    const reader = request.body?.getReader();
    if (!reader) return new NextResponse(null, { status: 400 });
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); return new NextResponse(null, { status: 413 }); }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    if (!await verifyFalWebhook(request.headers, bytes)) return new NextResponse(null, { status: 401 });
    let body;
    try { body = JSON.parse(bytes.toString('utf8')); } catch { return new NextResponse(null, { status: 400 }); }
    const requestId = body.request_id;
    if (typeof requestId !== 'string' || !/^[\w-]{1,256}$/.test(requestId)
      || !['OK', 'ERROR'].includes(body.status)
      || ![body.request_id, body.gateway_request_id].includes(request.headers.get('x-fal-webhook-request-id'))) return new NextResponse(null, { status: 400 });
    const db = createAdminClient();
    const { data: row, error } = await db.from('daily_budget_ledger')
      .select('user_id,endpoint,status,provider_request_id,operation,media_ref,source_type,source_id,node_id')
      .eq('id', id).single();
    if (error || !row) throw new Error('FAL usage reservation unavailable.');
    if (row.provider_request_id && row.provider_request_id !== requestId) return new NextResponse(null, { status: 409 });
    await bindFalRequest(id, row.user_id, requestId);
    // A lost submit response can leave the take reserved without a queue ID.
    // Recover only the exact server-stamped target, never a callback payload URL.
    if (row.operation === 'narration-take' && typeof row.media_ref === 'string') {
      const model = NARRATION_MODELS.find(item => item.endpoint === row.endpoint);
      const takeId = row.media_ref.split('/')[1]?.split('.')[0];
      const validSource = (row.source_type === 'chat' && row.node_id === null)
        || (row.source_type === 'canvas' && typeof row.node_id === 'string' && row.node_id.trim());
      if (model && validSource && isClientId(row.source_id) && isClientId(takeId)
        && row.media_ref === `gcs:${row.user_id}/${takeId}.mp3`) {
        const repair = db.from('generations').update({ fal_request_id: requestId, status: 'processing' })
          .eq('id', takeId).eq('user_id', row.user_id).eq('media_type', 'audio').eq('model', model.id)
          .eq('source_type', row.source_type).eq('source_id', row.source_id)
          .eq('parameters->>operation', 'narration-take').eq('parameters->>endpoint', model.endpoint)
          .eq('parameters->>takeId', takeId).eq('status', 'pending').is('fal_request_id', null);
        const { error: repairError } = await (row.node_id ? repair.eq('node_id', row.node_id) : repair.is('node_id', null));
        if (repairError) throw new Error('Could not recover the narration receipt.');
      }
    }
    if (row.status === 'completed' || row.status === 'failed') return NextResponse.json({ ok: true });
    {
      // Never trust payload-supplied URLs, costs or units. Read provider billing
      // with our own credentials; a DB failure returns 503 so fal retries.
      const status = await fal.queue.status(row.endpoint, { requestId, logs: false });
      if (status.status !== 'COMPLETED') throw new Error('FAL result is not ready yet.');
      try {
        await fetchFalQueueResult(status.response_url, requestId, body.status === 'ERROR');
      } catch (error) {
        // A signed failure still reads any billing headers before acknowledgment.
        if (!(body.status === 'ERROR' && error instanceof ApiError)) throw error;
      }
    }
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: 'Usage accounting will retry.' }, { status: 503 });
  }
}
