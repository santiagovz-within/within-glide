import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';

/** Scoped to an original image's history, so it stays stable across URL signing. */
export const ORIGINAL_IMAGE_VERSION_ID = 'original';
export const IMAGE_EDIT_ENDPOINT = 'google/nano-banana-3/edit';
export const EDITED_IMAGE_COLOR = '#ffc9d9';

export interface ImageEditableNodeData {
  imageEdits?: ImageEditHistory[];
}

export function isImageEditorNode(node: { type?: string; data?: Record<string, unknown> }) {
  return node.type === 'imageGenNode' || node.type === 'imageInputNode'
    || (node.type === 'mediaInputNode' && node.data?.mediaType !== 'video');
}

export interface ImageEditVersion {
  id: string;
  originalImageUrl: string;
  baseImageUrl: string;
  baseVersionId?: string;
  imageUrl: string;
  prompt: string;
  createdAt: string;
  objectId?: string;
  objectLabel?: string;
}

export interface ImageEditHistory {
  originalImageUrl: string;
  /** Completed edits only. Generating an edit never replaces the original URL. */
  versions: ImageEditVersion[];
  favoriteVersionId?: string;
}

export interface ImageEditJob extends Omit<ImageEditVersion, 'imageUrl'> {
  nodeId: string;
  imageUrl?: string;
  status: string;
  requestId?: string;
  endpoint?: string;
  errorMessage?: string;
}

export function sameImageEditSource(a: string, b: string) {
  return canonicalizeGcsUrl(a) === canonicalizeGcsUrl(b);
}

export function getImageEditHistory(histories: ImageEditHistory[] | undefined, originalImageUrl: string) {
  return histories?.find(history => sameImageEditSource(history.originalImageUrl, originalImageUrl));
}

export function hasImageEdits(histories: ImageEditHistory[] | undefined, originalImageUrl: string) {
  return !!getImageEditHistory(histories, originalImageUrl)?.versions.length;
}

/** Favorites take precedence; viewing an old version never changes this choice. */
export function resolveEditedImageUrl(histories: ImageEditHistory[] | undefined, originalImageUrl: string): string {
  const history = getImageEditHistory(histories, originalImageUrl);
  if (!history || history.favoriteVersionId === ORIGINAL_IMAGE_VERSION_ID) return originalImageUrl;
  return history.versions.find(version => version.id === history.favoriteVersionId)?.imageUrl
    ?? history.versions.at(-1)?.imageUrl ?? originalImageUrl;
}

function canonicalVersion(version: ImageEditVersion): ImageEditVersion {
  return {
    id: version.id,
    originalImageUrl: canonicalizeGcsUrl(version.originalImageUrl),
    baseImageUrl: canonicalizeGcsUrl(version.baseImageUrl),
    baseVersionId: version.baseVersionId,
    imageUrl: canonicalizeGcsUrl(version.imageUrl),
    prompt: version.prompt,
    createdAt: version.createdAt,
    objectId: version.objectId,
    objectLabel: version.objectLabel,
  };
}

/** Merge recovered/late results without dropping another image's history or favorite. */
export function mergeImageEditVersions(histories: ImageEditHistory[] | undefined, incoming: ImageEditVersion[]): ImageEditHistory[] {
  const previous = histories ?? [];
  let result = previous;
  for (const item of incoming) {
    const version = canonicalVersion(item);
    const index = result.findIndex(history => sameImageEditSource(history.originalImageUrl, version.originalImageUrl));
    const history = result[index];
    const old = history?.versions.find(candidate => candidate.id === version.id);
    if (old && JSON.stringify(canonicalVersion(old)) === JSON.stringify(version)) continue;
    const versions = [...(history?.versions.filter(candidate => candidate.id !== version.id) ?? []), version]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const next = { ...history, originalImageUrl: version.originalImageUrl, versions };
    result = index < 0 ? [...result, next] : result.map((value, i) => i === index ? next : value);
  }
  return result;
}

export function setImageEditFavorite(histories: ImageEditHistory[] | undefined, originalImageUrl: string, versionId?: string): ImageEditHistory[] {
  const previous = histories ?? [];
  const history = getImageEditHistory(previous, originalImageUrl);
  if (versionId && versionId !== ORIGINAL_IMAGE_VERSION_ID && !history?.versions.some(version => version.id === versionId)) {
    throw new Error('This image version is no longer available.');
  }
  if (history?.favoriteVersionId === versionId) return previous;
  const next = { originalImageUrl: canonicalizeGcsUrl(originalImageUrl), versions: history?.versions ?? [], favoriteVersionId: versionId };
  return history ? previous.map(value => value === history ? next : value) : [...previous, next];
}
