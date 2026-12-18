import { isClientId } from '@/lib/flowClients';
import { signGcsRef } from '@/lib/gcs';
import { requireHiggsfieldUser } from '@/lib/higgsfield/auth';
import { creditCost, recordCharge } from '@/lib/higgsfield/billing';
import { getOwnedHiggsfieldJob } from '@/lib/higgsfield/usage';
import { readJob } from '@/lib/higgsfield/generation';
import { connectionError, HiggsfieldError, withHiggsfield } from '@/lib/higgsfield/mcp';
import { saveResult } from '@/lib/higgsfield/media';
import { videoGenerationMetadata } from '@/lib/seedanceDraft';
import { createClient } from '@/lib/supabase/server';

const notFound = () => Response.json({ error: 'Higgsfield generation not found.' }, { status: 404 });

export async function GET(_request: Request, { params }: { params: Promise<{ requestId: string }> }) {
  try {
    const userId = await requireHiggsfieldUser();
    const { requestId: id } = await params;
    if (!isClientId(id)) return notFound();
    const db = await createClient();
    const { data: row, error } = await db.from('generations')
      .select('id, model, media_type, media_url, parameters, status, error_message, created_at')
      .eq('id', id).eq('user_id', userId).maybeSingle();
    if (error) throw new HiggsfieldError('Could not load the saved generation.', 503);
    if (row?.parameters?.provider !== 'higgsfield' ||
        !((row.model === 'higgsfield-soul-2' && row.media_type === 'image')
        || (row.model === 'higgsfield-genjutsu' && row.media_type === 'video'))) return notFound();

    const completed = async (ref: string) => {
      if (!ref.startsWith('gcs:' + userId + '/')) throw new HiggsfieldError('Invalid saved generation.', 503);
      return Response.json({
        status: 'completed', generationId: id, mediaUrls: [await signGcsRef(ref)],
        ...(row.media_type === 'video' ? { videoMetadata: videoGenerationMetadata(row) } : {}),
      });
    };
    const failed = (message: string) => Response.json({ status: 'failed', error: message, generationId: id, requestId: id });
    if (row.status === 'completed') return await completed(row.media_url);
    if (row.status === 'failed') return failed(row.error_message || 'Higgsfield generation failed.');

    // A shared MCP grant can read other members' jobs. Only trust the
    // provider ID bound to this user and generation by the server.
    const jobId = await getOwnedHiggsfieldJob(userId, id);
    if (!jobId && Date.now() - Date.parse(row.created_at) < 15 * 60_000) {
      return Response.json({ status: 'pending', pollAfter: 5 });
    }
    // An interrupted submission has no provider ID. Never resubmit it on poll.
    const result = jobId
      ? await withHiggsfield(userId, async call => {
        const data = await call('job_status', { jobId });
        const job = readJob(data, jobId);
        const charge = creditCost(data);
        if (charge !== undefined && job.status !== 'pending') await recordCharge(userId, id, charge);
        return job;
      })
      : { status: 'failed' as const, error: 'Submission unconfirmed. Ask a Glide admin to check Higgsfield Assets before retrying.' };
    if (result.status === 'pending') return Response.json(result);

    const saved = result.status === 'completed' ? await saveResult(userId, id, row.media_type, result.url) : null;
    const update = db.from('generations').update(result.status === 'failed'
      ? { status: 'failed', error_message: result.error }
      : { status: 'completed', media_url: saved!.mediaUrl, width: saved!.width, height: saved!.height })
      .eq('id', id).eq('user_id', userId).eq('status', 'processing');
    const outcome = await update.select('id').maybeSingle();
    if (outcome.error) throw new HiggsfieldError('Could not save the generation result. Glide will retry.', 503);
    // Another tab finalized this row. Re-read its authoritative result on the next poll.
    if (!outcome.data) return Response.json({ status: 'pending', pollAfter: 1 });
    const response = result.status === 'failed' ? failed(result.error) : await completed(saved!.mediaUrl);
    response.headers.set('X-Higgsfield-Usage-Changed', '1');
    return response;
  } catch (error) {
    // Connection, storage and network failures leave a recoverable job processing.
    return connectionError(error);
  }
}
