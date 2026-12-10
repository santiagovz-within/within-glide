import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import { FlowClientError } from '@/lib/flowClients';
import { mediaEditorTargetKey, type MediaEditorTarget } from '@/lib/mediaImageEdits';
import { mediaEditorJobs, requireMediaEditorAsset, resolveMediaEditorAsset } from '@/lib/mediaImageEditorServer';

function failure(error: unknown) {
  return NextResponse.json({ error: error instanceof FlowClientError ? error.message : 'Could not save image editing. Please try again.' },
    { status: error instanceof FlowClientError ? error.status : 503 });
}
function target(value: unknown): MediaEditorTarget {
  if (!value || typeof value !== 'object') throw new FlowClientError('Choose an image.');
  const item = value as MediaEditorTarget;
  if ('generationId' in item && typeof item.generationId === 'string') return { generationId: item.generationId };
  if ('imageUrl' in item && typeof item.imageUrl === 'string' && (!('sessionId' in item) || item.sessionId === undefined || typeof item.sessionId === 'string')) return { imageUrl: item.imageUrl, sessionId: item.sessionId };
  throw new FlowClientError('Invalid image editor target.');
}
export async function POST(request: NextRequest) {
  try {
    const db = await createClient(); const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await request.json();
    if (body.action === 'lookup') {
      if (!Array.isArray(body.targets) || body.targets.length > 64) throw new FlowClientError('Choose up to 64 images.');
      const entries = [];
      // Bound concurrent ownership/history reads for large gallery pages.
      for (let start = 0; start < body.targets.length; start += 6) {
        entries.push(...await Promise.all(body.targets.slice(start, start + 6).map(async (value: unknown) => {
          const input = target(value), key = mediaEditorTargetKey(input);
          try {
            const asset = await resolveMediaEditorAsset(db, user.id, input);
            return { key, record: asset ? { asset, jobs: await mediaEditorJobs(db, user.id, asset) } : null };
          } catch (error) { return { key, error: error instanceof Error ? error.message : 'Could not load image edits.' }; }
        })));
      }
      return NextResponse.json({ entries });
    }
    if (body.action !== 'open') throw new FlowClientError('Invalid image editor action.');
    const asset = await resolveMediaEditorAsset(db, user.id, target(body.target), true);
    return NextResponse.json({ asset, jobs: await mediaEditorJobs(db, user.id, asset!) });
  } catch (error) { return failure(error); }
}
export async function PATCH(request: NextRequest) {
  try {
    const db = await createClient(); const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { assetId, favoriteVersionId } = await request.json();
    if (favoriteVersionId !== null && typeof favoriteVersionId !== 'string') throw new FlowClientError('Choose a saved version.');
    const asset = await requireMediaEditorAsset(db, user.id, assetId);
    const jobs = await mediaEditorJobs(db, user.id, asset);
    if (favoriteVersionId && favoriteVersionId !== 'original' && !jobs.some(job => job.id === favoriteVersionId && job.status === 'completed' && job.imageUrl)) {
      throw new FlowClientError('This version does not belong to the selected image.', 403);
    }
    const { data, error } = await createAdminClient().from('image_editor_assets').update({ favorite_version_id: favoriteVersionId, updated_at: new Date().toISOString() })
      .eq('id', asset.id).eq('user_id', user.id).select('*').single();
    if (error) throw new FlowClientError('Could not save your favorite. Please try again.', 503);
    return NextResponse.json({ asset: data, jobs });
  } catch (error) { return failure(error); }
}
