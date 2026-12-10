import type { ImageEditJob } from '@/lib/imageEdits';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';

export type MediaEditorTarget = { generationId: string } | { imageUrl: string; sessionId?: string };
export interface MediaEditorAsset {
  id: string;
  source_type: 'canvas' | 'chat';
  source_id: string;
  node_id: string;
  original_image_url: string;
  model: string;
  generation_id?: string | null;
  favorite_version_id: string | null;
  updated_at: string;
}
export interface MediaEditorRecord { asset: MediaEditorAsset; jobs: ImageEditJob[] }
export const mediaEditorRecoveryKey = (assetId: string) => `asset:${assetId}`;
export function mediaEditorTargetKey(target: MediaEditorTarget) {
  return 'generationId' in target ? `generation:${target.generationId}`
    : `reference:${canonicalizeGcsUrl(target.imageUrl)}`;
}
