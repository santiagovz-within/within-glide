import { ApiError, fal } from '@fal-ai/client';
import { buildNarrationInput, NARRATION_OUTPUT_FORMAT, normalizeNarrationSettings } from '@/lib/api/narration';
import { submitBudgetedFal } from '@/lib/budgetedFal';
import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { describeFalError } from '@/lib/falErrors';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { FlowClientError, isClientId } from '@/lib/flowClients';
import { createClient } from '@/lib/supabase/server';

fal.config({ credentials: process.env.FAL_KEY });

function parseTake(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid narration request.');
  const body = value as Record<string, unknown>;
  const { sourceType, sourceId, nodeId, paragraphId, takeId } = body;
  if ((sourceType !== 'chat' && sourceType !== 'canvas') || !isClientId(sourceId)) {
    throw new Error('Choose a recording session or canvas.');
  }
  if (!isClientId(takeId) || !isClientId(paragraphId)) throw new Error('Invalid paragraph or take ID.');
  if (sourceType === 'canvas' && (typeof nodeId !== 'string' || !nodeId.trim() || nodeId.length > 256)) {
    throw new Error('Choose a narration node.');
  }
  return {
    ...buildNarrationInput(body), sourceType, sourceId: sourceId.toLowerCase(),
    nodeId: sourceType === 'canvas' ? nodeId as string : null, paragraphId, takeId: takeId.toLowerCase(),
  };
}

export async function POST(request: Request) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    let take;
    try {
      take = parseTake(await request.json().catch(() => null));
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 400 });
    }
    const { sourceType, sourceId, nodeId, paragraphId, takeId, model, settings, text, input } = take;
    const scope = { sourceType, sourceId, nodeId };
    if (sourceType === 'chat') {
      const { data, error } = await db.from('chat_sessions').select('id')
        .eq('id', sourceId).eq('user_id', user.id).eq('kind', 'audio').maybeSingle();
      if (error) throw new FlowClientError('Could not verify the recording session.', 503);
      if (!data) throw new FlowClientError('Recording session not found.', 404);
    }

    // The primary key reserves one billable attempt across reloads and tabs.
    // Replaying it never requires a second budget hold, even at the daily cap.
    const replay = async () => {
      const { data, error } = await db.from('generations')
        .select('id, source_type, source_id, node_id, prompt, parameters, status, fal_request_id, error_message, created_at')
        .eq('id', takeId).eq('user_id', user.id).maybeSingle();
      if (error) throw new FlowClientError('Could not check this take. Please try again.', 503);
      if (!data) return null;
      if (data.parameters?.operation !== 'narration-take' || data.source_type !== sourceType
          || data.source_id !== sourceId || data.node_id !== nodeId || data.parameters.paragraphId !== paragraphId
          || data.prompt !== text || JSON.stringify(normalizeNarrationSettings(data.parameters.settings)) !== JSON.stringify(settings)) {
        throw new FlowClientError('This take already belongs to another recording.', 409);
      }
      if (data.status === 'pending' && !data.fal_request_id && Date.now() - Date.parse(data.created_at) > 15 * 60_000) {
        return Response.json({ generationId: takeId, requestId: null, status: 'failed',
          error: 'Submission could not be confirmed. Check Fal usage before recording a new take.' });
      }
      return Response.json({ generationId: takeId, requestId: data.fal_request_id, status: data.status,
        ...(data.error_message ? { error: data.error_message } : {}) });
    };
    const existing = await replay();
    if (existing) return existing;

    await assertDailyBudget(user.id);
    // This verifies canvas ownership and client attribution even if the new
    // node hasn't autosaved. A paragraph never resets the node's final track.
    const headers = await getFalStorageHeaders({ userId: user.id, sourceType, sourceId });
    const { error: reserveError } = await db.from('generations').insert({
      id: takeId, user_id: user.id, source_type: sourceType, source_id: sourceId, node_id: nodeId,
      model: model.id, prompt: text, media_type: 'audio', media_url: '', status: 'pending',
      parameters: { operation: 'narration-take', paragraphId, takeId, settings,
        endpoint: model.endpoint, outputFormat: NARRATION_OUTPUT_FORMAT },
    });
    if (reserveError?.code === '23505') {
      return await replay() ?? Response.json({ error: 'This take ID is unavailable.' }, { status: 409 });
    }
    if (reserveError) throw new FlowClientError('Could not save the take. No speech was submitted.', 503);

    let requestId: string;
    try {
      ({ request_id: requestId } = await submitBudgetedFal(user.id, model.endpoint, {
        input, headers, usage: { ...scope, operation: 'narration-take', mediaRef: `gcs:${user.id}/${takeId}.mp3` },
      }));
      if (!requestId) throw new Error('Fal did not confirm this take. Check usage before recording another.');
    } catch (error) {
      // A timeout can happen after Fal has accepted the request. Keep its
      // reservation recoverable and never translate it into a safe retry.
      const notSubmitted = error instanceof Error && 'submitted' in error && error.submitted === false;
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      if (!notSubmitted && !rejected) {
        return Response.json({ error: 'Fal did not confirm this take. Check usage before recording another.',
          generationId: takeId }, { status: 503 });
      }
      await db.from('generations').update({ status: 'failed', error_message: describeFalError(error) })
        .eq('id', takeId).eq('user_id', user.id).eq('status', 'pending');
      throw error;
    }

    // Only retry the storage write. Never resubmit speech when the queue
    // already accepted it, or overwrite completion by another poller.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { data, error } = await db.from('generations').update({ status: 'processing', fal_request_id: requestId })
          .eq('id', takeId).eq('user_id', user.id).eq('status', 'pending').select('id').maybeSingle();
        if (error) continue;
        if (data) return Response.json({ generationId: takeId, requestId, status: 'processing' });
        const saved = await replay();
        if (saved) return saved;
      } catch { /* Retry the same take ID after a transient storage failure. */ }
    }
    return Response.json({ error: 'Fal accepted the take, but Glide could not save its request ID. Check usage before recording again.',
      requestId, generationId: takeId }, { status: 503 });
  } catch (error) {
    const budgetError = budgetErrorResponse(error);
    if (budgetError) return Response.json({ ...await budgetError.json(), status: 'failed' },
      { status: budgetError.status, headers: budgetError.headers });
    if (error instanceof FlowClientError) return Response.json({ status: 'failed', error: error.message }, { status: error.status });
    return Response.json({ error: describeFalError(error) }, { status: 500 });
  }
}
