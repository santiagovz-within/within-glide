import { createHash } from 'node:crypto';
import { getNarrationModel, NARRATION_OUTPUT_FORMAT } from '@/lib/api/narration';
import { isClientId } from '@/lib/flowClients';
import { signGcsRef, uploadToGCS } from '@/lib/gcs';
import { MAX_PARAGRAPHS } from '@/lib/narration';
import { assembleNarration, NarrationAssemblyError } from '@/lib/narrationAssembly';
import { createClient } from '@/lib/supabase/server';
import type { Generation } from '@/types';

type Client = Awaited<ReturnType<typeof createClient>>;
type Source = { userId: string; sourceType: 'chat' | 'canvas'; sourceId: string; nodeId: string | null };
const assembling = new Map<string, Promise<Generation>>();

async function checkSource(db: Client, { userId, sourceType, sourceId, nodeId }: Source) {
  const query = sourceType === 'chat'
    ? db.from('chat_sessions').select('id').eq('kind', 'audio')
    : db.from('flows').select('id').contains('flow_data', { nodes: [{ id: nodeId, type: 'narrationNode' }] });
  const { data, error } = await query.eq('id', sourceId).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  if (!data) throw new NarrationAssemblyError('Recording session or narration node not found.', 404);
}

async function buildTrack(db: Client, source: Source, id: string, generationIds: string[]) {
  const { userId, sourceId, sourceType, nodeId } = source;
  const query = db.from('generations').select('id, model, media_url, parameters, prompt')
    .eq('user_id', userId).eq('source_type', sourceType).eq('source_id', sourceId)
    .eq('media_type', 'audio').eq('status', 'completed').eq('parameters->>operation', 'narration-take')
    .in('id', generationIds);
  const { data, error } = await (nodeId ? query.eq('node_id', nodeId) : query.is('node_id', null));
  if (error) throw error;
  const byId = new Map(data?.map(take => [take.id, take]));
  const paragraphs = new Set<string>();
  const script = generationIds.map(takeId => {
    const take = byId.get(takeId);
    const paragraph = take?.parameters?.paragraphId;
    if (!take || !getNarrationModel(take.model) || !isClientId(paragraph) ||
        take.media_url !== `gcs:${userId}/${takeId}.mp3` || typeof take.prompt !== 'string' || !take.prompt.trim()) {
      throw new NarrationAssemblyError('Select a completed narration take for every paragraph.', 409);
    }
    if (paragraphs.has(paragraph.toLowerCase())) throw new NarrationAssemblyError('Select only one take per paragraph.');
    paragraphs.add(paragraph.toLowerCase());
    return take.prompt;
  }).join('\n\n');

  const path = `${userId}/${id}.mp3`;
  const existingTrack = async (): Promise<Generation | null> => {
    const { data: saved, error } = await db.from('generations').select('*')
      .eq('id', id).eq('user_id', userId).maybeSingle();
    if (error) throw error;
    if (saved && (saved.model !== 'elevenlabs-narration' || saved.media_type !== 'audio' ||
        saved.source_type !== sourceType || saved.source_id !== sourceId || saved.node_id !== nodeId ||
        saved.parameters?.operation !== 'narration-track' || saved.status !== 'completed' ||
        JSON.stringify(saved.parameters.generationIds) !== JSON.stringify(generationIds) ||
        saved.media_url !== `gcs:${path}`)) {
      throw new NarrationAssemblyError('This track could not be verified.', 409);
    }
    return saved;
  };
  const previous = await existingTrack();
  if (previous) return previous;

  const { audio, duration } = await assembleNarration(userId, generationIds);
  const ref = await uploadToGCS(audio, path, 'audio/mpeg', { timeoutMs: 60_000 });
  const { data: saved, error: saveError } = await db.from('generations').insert({
    id, user_id: userId, source_type: sourceType, source_id: sourceId, node_id: nodeId,
    model: 'elevenlabs-narration', prompt: script, media_type: 'audio', media_url: ref,
    duration_seconds: duration, status: 'completed', fal_cost_usd: 0,
    parameters: { operation: 'narration-track', generationIds, outputFormat: NARRATION_OUTPUT_FORMAT, duration },
  }).select('*').single();
  if (saveError?.code === '23505') {
    // A concurrent assembly on another instance won the unique-key race.
    const winner = await existingTrack();
    if (winner) return winner;
  }
  if (saveError || !saved) throw new NarrationAssemblyError('Could not save the assembled track. Try assembling again.', 503);
  return saved;
}

export async function POST(request: Request) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await request.json().catch(() => null);
    if (!body || !isClientId(body.sourceId) || (body.sourceType !== 'chat' && body.sourceType !== 'canvas')
      || (body.sourceType === 'chat' ? body.nodeId != null
        : typeof body.nodeId !== 'string' || !body.nodeId.trim() || body.nodeId.length > 256)) {
      throw new NarrationAssemblyError('A saved recording session or narration node is required.');
    }
    const ids: unknown = body.generationIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_PARAGRAPHS || !ids.every(isClientId)) {
      throw new NarrationAssemblyError(`Select between 1 and ${MAX_PARAGRAPHS} narration takes.`);
    }
    const generationIds = ids.map(id => id.toLowerCase());
    if (new Set(generationIds).size !== ids.length) throw new NarrationAssemblyError('A take was selected twice.');
    const source: Source = { userId: user.id, sourceType: body.sourceType, sourceId: body.sourceId.toLowerCase(), nodeId: body.nodeId ?? null };
    await checkSource(db, source);

    // The ordered selection identifies one immutable track across tabs, retries
    // and instances. Changing take or order produces a new recording.
    const digest = createHash('sha256').update(JSON.stringify(['narration-track-v1', source, generationIds])).digest('hex');
    const id = [digest.slice(0, 8), digest.slice(8, 12), '8' + digest.slice(13, 16),
      'a' + digest.slice(17, 20), digest.slice(20, 32)].join('-');
    let pending = assembling.get(id);
    if (!pending) {
      if (assembling.size >= 2) throw new NarrationAssemblyError('Glide is assembling other tracks. Try again shortly.', 429);
      pending = buildTrack(db, source, id, generationIds).finally(() => assembling.delete(id));
      assembling.set(id, pending);
    }
    const generation = await pending;
    return Response.json({ generation, mediaUrl: await signGcsRef(generation.media_url) },
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof NarrationAssemblyError) return Response.json({ error: error.message }, { status: error.status });
    return Response.json({ error: 'Could not assemble the narration. Please try again.' }, { status: 503 });
  }
}
