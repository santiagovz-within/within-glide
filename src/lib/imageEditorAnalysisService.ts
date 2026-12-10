import 'server-only';

import { GoogleGenAI } from '@google/genai';
import type { SupabaseClient } from '@supabase/supabase-js';
import sharp from 'sharp';
import { FlowClientError, isClientId } from '@/lib/flowClients';
import { getGcsBucket } from '@/lib/gcs';
import { analyzeEditorImage } from '@/lib/imageEditorAnalysis';
import { getOrCreateEditorAnalysis, readEditorAnalysis, type ImageAnalysisScope } from '@/lib/imageEditorAnalysisCache';
import { analyzeEditedRegion } from '@/lib/imageEditorRegionalAnalysis';
import { loadEditorImage } from '@/lib/imageEditorServer';
import { validateMaskSourceUrl } from '@/lib/maskGenerationServer';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';

interface AnalysisOptions { versionId?: string; refresh?: boolean; cacheOnly?: boolean }

/** Use only the saved, completed edit's lineage, never client-supplied masks/parents. */
async function editedImageLineage(db: SupabaseClient, scope: ImageAnalysisScope, versionId?: string) {
  if (versionId === 'original') return undefined;
  let query = db.from('generations').select('id,media_url,parameters')
    .eq('user_id', scope.userId).eq('source_type', scope.sourceType ?? 'canvas').eq('source_id', scope.sourceId)
    .eq('node_id', scope.nodeId).eq('status', 'completed').eq('parameters->>operation', 'image-edit');
  query = versionId ? query.eq('id', versionId) : query.eq('media_url', scope.imageRef);
  const { data: row, error } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw new FlowClientError('Could not load this version’s saved analysis details. Please try again.', 503);
  if (!row || typeof row.media_url !== 'string' || canonicalizeGcsUrl(row.media_url) !== scope.imageRef) return undefined;
  const version = row.parameters?.imageEditVersion;
  const composite = row.parameters?.maskComposite;
  if (typeof version?.baseImageUrl !== 'string' || typeof composite?.maskRef !== 'string'
    || typeof composite?.sourceRef !== 'string'
    || !composite.maskRef.startsWith(`gcs:${scope.userId}/image-editor/`)
    || !composite.sourceRef.startsWith(`gcs:${scope.userId}/image-editor/`)) return undefined;
  let baseRef: string;
  try {
    if (!version.baseImageUrl.startsWith('gcs:')) validateMaskSourceUrl(version.baseImageUrl);
    baseRef = canonicalizeGcsUrl(version.baseImageUrl);
  } catch { return undefined; }
  if (baseRef === scope.imageRef || (baseRef.startsWith('gcs:')
    && !baseRef.startsWith(`gcs:${scope.userId}/`) && !baseRef.startsWith(`gcs:refs/${scope.userId}/`))) return undefined;
  return { baseRef, maskRef: composite.maskRef as string,
    editedObjectId: typeof version.objectId === 'string' ? version.objectId : undefined };
}

async function savedEditMask(ref: string): Promise<Buffer | undefined> {
  try {
    const [bytes] = await getGcsBucket().file(ref.slice(4)).download();
    return bytes;
  } catch (error) {
    // Old masks may have been removed; a full scan of that version is still valid.
    if (typeof error === 'object' && error !== null && 'code' in error && Number(error.code) === 404) return undefined;
    throw new FlowClientError('Could not load the saved edit area. Please try again.', 503);
  }
}

/** Caller must verify current image/flow access before any cache lookup. */
export async function getImageEditorAnalysis(db: SupabaseClient, scope: ImageAnalysisScope, sourceUrl: string, options: AnalysisOptions = {}) {
  if (options.versionId !== undefined && options.versionId !== 'original' && !isClientId(options.versionId)) {
    throw new FlowClientError('Choose a saved image version.');
  }
  // A cache miss is intentional: an edited version is scanned only on request.
  if (options.cacheOnly) return (await readEditorAnalysis(scope)) ?? null;
  return getOrCreateEditorAnalysis(scope, async () => {
    const [image, lineage] = await Promise.all([
      loadEditorImage(sourceUrl), editedImageLineage(db, scope, options.versionId),
    ]);
    if (!process.env.GOOGLE_AI_API_KEY) throw new Error('Image analysis is not configured.');
    const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_AI_API_KEY });
    if (lineage && !options.refresh) {
      const baseAnalysis = await readEditorAnalysis({ ...scope, imageRef: lineage.baseRef });
      if (baseAnalysis) {
        const mask = await savedEditMask(lineage.maskRef);
        if (mask) {
          const regional = await analyzeEditedRegion(ai, { ...image, mask, baseAnalysis, editedObjectId: lineage.editedObjectId });
          if (regional) return regional;
        }
      }
    }
    const preview = await sharp(image.original).resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 }).toBuffer();
    // A valid empty scene is also a reusable result, not a reason to buy another scan.
    const objects = await analyzeEditorImage(ai, preview, { allowEmpty: true });
    return { width: image.width, height: image.height, objects };
  }, { refresh: options.refresh });
}
