import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError, isClientId as isUuid, requireGenerationClient } from '@/lib/flowClients';
import { requireHiggsfieldUser } from '@/lib/higgsfield/auth';
import {
  characterInput, characterSource, pollCharacter, trainCharacter, unknownTraining,
  type CharacterInput, type CharacterResult, type CharacterSource,
} from '@/lib/higgsfield/characters';
import { connectionError, HiggsfieldError, higgsfieldFailure, withHiggsfield } from '@/lib/higgsfield/mcp';
import { createAdminClient } from '@/lib/supabase/server';

const TABLE = 'higgsfield_characters';
const headers = { 'Cache-Control': 'private, no-store' };
const storageError = () => new HiggsfieldError('Glide could not check the saved training request. Please try again.', 503);
type DB = ReturnType<typeof createAdminClient>;
interface Training extends CharacterResult {
  training_id: string;
  name: string;
  photo_urls: string[];
  created_at: string;
}

function response(row: Training) {
  return Response.json({
    trainingId: row.training_id, name: row.name, createdAt: row.created_at, photoUrls: row.photo_urls,
    status: row.status, ...(row.status === 'processing' && { pollAfter: 15 }),
    ...(row.status === 'completed' && { soulId: row.soul_id }),
    ...(row.preview_url && { previewUrl: row.preview_url }),
    ...(row.error_message && { error: row.error_message }),
  }, { headers });
}

async function findTraining(db: DB, userId: string, key: string | CharacterSource, activeOnly = false): Promise<Training | null> {
  let query = db.from(TABLE).select('*').eq('user_id', userId);
  if (typeof key === 'string') query = query.eq('training_id', key);
  else {
    query = query.eq('source_type', key.sourceType).eq('source_id', key.sourceId);
    query = key.nodeId ? query.eq('node_id', key.nodeId) : query.is('node_id', null);
    if (activeOnly) query = query.eq('status', 'processing');
  }
  const { data, error } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw storageError();
  return data;
}

async function guardSource(db: DB, userId: string, input: CharacterInput, clientId: string | null) {
  if (input.sourceType === 'chat') {
    const { data, error } = await db.from('chat_sessions').select('id')
      .eq('id', input.sourceId).eq('user_id', userId).eq('kind', 'image-video').maybeSingle();
    if (error) throw storageError();
    if (!data) throw new HiggsfieldError('Select an Image & Video chat.', 404);
    return;
  }
  if (!clientId) throw new HiggsfieldError('Choose a client for this canvas.', 409);
  // A just-added node may still be autosaving. Match the node, owner, client,
  // and storage policy atomically before allowing the first external transfer.
  for (let i = 0; i < 4; i++) {
    const { data, error } = await db.from('flows').update({ gcs_only_eligible: false })
      .eq('id', input.sourceId).eq('user_id', userId).eq('client_id', clientId).eq('is_gcs_only', false)
      .contains('flow_data', { nodes: [{ id: input.nodeId, type: 'createCharacterNode' }] })
      .select('id').maybeSingle();
    if (error) throw storageError();
    if (data) return;
    if (i < 3) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new HiggsfieldError('Save the character node to a canvas that allows Higgsfield before training.', 409);
}

// A stale poll can never replace a terminal result or discard a recovered Soul ID.
async function save(db: DB, userId: string, row: Training, result: CharacterResult): Promise<Training> {
  let query = db.from(TABLE).update(result).eq('user_id', userId)
    .eq('training_id', row.training_id).eq('status', 'processing');
  query = row.soul_id ? query.eq('soul_id', row.soul_id) : query.is('soul_id', null);
  const { data, error } = await query.select('*').maybeSingle();
  if (error) throw storageError();
  const current = data ?? await findTraining(db, userId, row.training_id);
  if (!current) throw storageError();
  return current;
}

export async function POST(request: Request) {
  try {
    const userId = await requireHiggsfieldUser(request);
    const input = characterInput(await request.json().catch(() => null), userId);
    const db = createAdminClient();
    const existing = await findTraining(db, userId, input.trainingId);
    if (existing) return response(existing);

    await assertDailyBudget(userId);
    const clientId = await requireGenerationClient(db, userId, input);
    return await withHiggsfield(userId, async call => {
      await guardSource(db, userId, input, clientId);
      const { data: row, error } = await db.from(TABLE).insert({
        user_id: userId, training_id: input.trainingId, source_type: input.sourceType,
        source_id: input.sourceId, node_id: input.nodeId, client_id: clientId,
        name: input.name, photo_urls: input.photos,
      }).select('*').single();
      if (error?.code === '23505') {
        const saved = await findTraining(db, userId, input.trainingId) ?? await findTraining(db, userId, input, true);
        if (saved) return response(saved);
        throw new HiggsfieldError('Training already started. Reload to check its status.', 409);
      }
      if (error || !row) throw storageError();

      let result: CharacterResult;
      try {
        result = await trainCharacter(call, userId, input);
      } catch (reason) {
        const failure = higgsfieldFailure(reason);
        result = { status: 'error', error_message: failure.status >= 500 ? unknownTraining : failure.message };
      }
      // Only retry the idempotent database write, never the paid tool.
      for (let attempt = 0; attempt < 3; attempt++) {
        try { return response(await save(db, userId, row, result)); } catch { /* Retry interrupted writes. */ }
      }
      return response({ ...row, status: 'error', error_message: unknownTraining });
    });
  } catch (error) {
    if (error instanceof FlowClientError) return Response.json({ error: error.message }, { status: error.status, headers });
    return budgetErrorResponse(error) ?? connectionError(error);
  }
}

export async function GET(request: Request) {
  try {
    const userId = await requireHiggsfieldUser();
    const params = new URL(request.url).searchParams;
    const id = params.get('trainingId');
    if (id !== null && !isUuid(id)) throw new HiggsfieldError('Invalid training ID.');
    const db = createAdminClient();
    const row = await findTraining(db, userId, id?.toLowerCase() ?? characterSource(Object.fromEntries(params)));
    // A fresh dialog doesn't need photos from a past success. A job that
    // finishes during this check must still notify the open Soul pickers.
    if (id === null && (!row || (params.get('sourceType') === 'chat' && row.status === 'completed'))) {
      return new Response(null, { status: 204, headers });
    }
    if (!row) throw new HiggsfieldError('No character training found.', 404);
    if (row.status !== 'processing') return response(row);

    if (!row.soul_id) {
      // A tab may poll before uploads finish. If submission was interrupted,
      // surface the uncertainty without ever starting another training run.
      if (Date.now() - Date.parse(row.created_at) < 15 * 60_000) return response(row);
      return response(await save(db, userId, row, { status: 'error', error_message: unknownTraining }));
    }
    const soulId = row.soul_id;
    const result = await withHiggsfield(userId, call => pollCharacter(call, userId, row.training_id, soulId));
    if (result.status === 'processing') return response({ ...row, ...result });
    const ready = response(await save(db, userId, row, result));
    ready.headers.set('X-Higgsfield-Usage-Changed', '1');
    return ready;
  } catch (error) {
    // Disconnection and transient status errors must leave the job recoverable.
    return connectionError(error);
  }
}
