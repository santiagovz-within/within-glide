import { createHash, randomUUID } from 'node:crypto';
import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError, requireGenerationClient } from '@/lib/flowClients';
import { registerGenerationAttempt } from '@/lib/generationAttempt';
import { requireHiggsfieldUser } from '@/lib/higgsfield/auth';
import { requireOwnedCharacter } from '@/lib/higgsfield/catalog';
import { bindHiggsfieldJob, getHiggsfieldUsage } from '@/lib/higgsfield/usage';
import { type GenerationInput, parseGeneration, submitGeneration } from '@/lib/higgsfield/generation';
import { connectionError, HiggsfieldError, higgsfieldFailure, withHiggsfield } from '@/lib/higgsfield/mcp';
import { importReference } from '@/lib/higgsfield/media';
import { createAdminClient, createClient } from '@/lib/supabase/server';

// A replayed canvas slot must not start another billable generation. The primary
// key doubles as a cross-instance reservation before we call a generation tool.
function generationId(userId: string, { attempt, parameters }: GenerationInput) {
  if (!attempt.generationRunId) return randomUUID();
  const digest = createHash('sha256').update(JSON.stringify([
    userId, attempt.sourceId, attempt.nodeId, attempt.generationRunId, parameters.slotIndex,
  ])).digest('hex');
  return [digest.slice(0, 8), digest.slice(8, 12), '8' + digest.slice(13, 16),
    'a' + digest.slice(17, 20), digest.slice(20, 32)].join('-');
}

function queued(id: string, endpoint: string) {
  const request = { generationId: id, requestId: id, endpoint, pollAfter: 5 };
  return Response.json({ ...request, status: 'pending', requests: [request] });
}

export async function POST(request: Request) {
  try {
    const userId = await requireHiggsfieldUser(request);
    const input = parseGeneration(await request.json().catch(() => null), userId);
    const { attempt, endpoint, kind, model, parameters, prompt } = input;
    const { sourceId, sourceType, nodeId } = attempt;
    const admin = createAdminClient();
    await assertDailyBudget(userId);
    await requireGenerationClient(admin, userId, attempt);
    if (input.kind === 'image' && input.parameters.higgsfieldSoulId) {
      await requireOwnedCharacter(userId, input.parameters.higgsfieldSoulId);
    }
    const db = await createClient();
    const id = generationId(userId, input);
    return await withHiggsfield(userId, async call => {
      if (sourceType === 'canvas') {
        // Higgsfield stores media in the linked workspace. Lock the storage
        // choice atomically with the check, before transferring any references.
        const { data, error } = await admin.from('flows').update({ gcs_only_eligible: false })
          .eq('id', sourceId).eq('user_id', userId).eq('is_gcs_only', false).select('id').maybeSingle();
        if (error) throw new HiggsfieldError('Could not verify the canvas storage setting.', 503);
        if (!data) throw new HiggsfieldError('Higgsfield is unavailable on GCS-only canvases.', 409);
      }
      const { error } = await db.from('generations').insert({
        id, user_id: userId, source_type: sourceType, source_id: sourceId, node_id: nodeId,
        model, prompt, parameters, reference_image_urls: input.images,
        media_type: kind, media_url: '', status: 'processing',
      });
      if (error?.code === '23505') {
        const { data: existing } = await db.from('generations').select('parameters')
          .eq('id', id).eq('user_id', userId).maybeSingle();
        if (existing?.parameters?.endpoint === endpoint) return queued(id, endpoint);
      }
      if (error) throw new HiggsfieldError('Glide could not reserve this generation. Please retry.', 503);

      let job;
      try {
        await registerGenerationAttempt(db, userId, attempt).catch(reason => {
          throw new HiggsfieldError(reason instanceof Error ? reason.message : 'Save your canvas and try again.', 409);
        });
        // Media must be imported to quote some jobs. Skip this transfer
        // when spending is already paused. The final reservation is atomic.
        if (input.images.length || input.videos.length) {
          const usage = await getHiggsfieldUsage(userId);
          if (usage.remaining === 0) {
            throw new HiggsfieldError(usage.limit === 0 ? 'An admin has paused Higgsfield spending.'
              : 'No daily Higgsfield credits available. Check your usage in Settings.', 402);
          }
        }
        // Preserve @image order without starting 30 transfers at once.
        const images: string[] = [];
        for (let i = 0; i < input.images.length; i += 3) {
          const group = input.images.slice(i, i + 3);
          images.push(...await Promise.all(group.map(ref => importReference(call, ref, 'image'))));
        }
        const video = input.videos.length ? await importReference(call, input.videos[0], 'video') : undefined;
        job = await submitGeneration(call, userId, id, input, images, video);
      } catch (reason) {
        const failure = higgsfieldFailure(reason);
        await db.from('generations').update({ status: 'failed', error_message: failure.message })
          .eq('id', id).eq('user_id', userId).eq('status', 'processing');
        return connectionError(failure);
      }

      // Retry only the idempotent database write. A timeout is never a reason
      // to re-submit the generation to Higgsfield.
      for (let retry = 0; retry < 3; retry++) {
        try {
          await bindHiggsfieldJob(userId, id, job.jobId);
          return queued(id, endpoint);
        } catch { /* Never store the provider job ID on a client-editable row. */ }
      }
      throw new HiggsfieldError('Job submitted. Glide could not save the job ID. Ask a Glide admin to check Higgsfield Assets before retrying.', 503);
    });
  } catch (error) {
    if (error instanceof FlowClientError) return Response.json({ error: error.message }, { status: error.status });
    return budgetErrorResponse(error) ?? connectionError(error);
  }
}
