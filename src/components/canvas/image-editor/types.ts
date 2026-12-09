import type { PromptTag } from '@/types';

/** Presentation contracts shared by the live editor and the isolated UI review. */
export interface EditorObject {
  id: string;
  label: string;
  description: string;
  color: string;
  /** Percent coordinates in the original image. */
  point: { x: number; y: number };
  crop: { x: number; y: number; width: number; height: number };
  /** SVG path in a 0–1000 square coordinate space, for prototype highlights. */
  outline: string;
}

export interface ImageEditorAsset {
  id: string;
  title: string;
  model: string;
  originalUrl: string;
  objects: EditorObject[];
  width?: number;
  height?: number;
}

export interface ImageEditorVersion {
  id: string;
  label: string;
  imageUrl: string;
  prompt: string;
  createdAt: string;
  baseVersionId?: string;
  /** Local color overlays illustrate changes without calling an AI service. */
  colors: Record<string, string>;
}

export interface EditorAnalysis { width: number; height: number; objects: EditorObject[] }
export interface EditorSelection { selectionToken: string; maskUrl: string; width: number; height: number }
export interface EditorEditRequest {
  baseVersionId: string;
  prompt: string;
  objectId: string;
  color: string;
  selection?: EditorSelection;
  /** Prepared by the shared canvas upload pipeline, in provider reference order. */
  referenceFiles?: File[];
  /** Stable visible labels, reconciled to the current reference indexes. */
  promptTags?: PromptTag[];
  /** Legacy single-reference callers remain supported. */
  referenceFile?: File;
}

export interface ImageEditorPreviewProps {
  asset: ImageEditorAsset;
  versions: ImageEditorVersion[];
  favoriteId?: string;
  onFavorite: (versionId?: string) => void;
  onCreateVersion: (edit: EditorEditRequest) => Promise<string>;
  onClose: () => void;
  /** The local review keeps its fixture workflow; production explicitly disables it. */
  previewMode?: boolean;
  onAnalyze?: (version: ImageEditorVersion, signal: AbortSignal, options?: { refresh?: boolean }) => Promise<EditorAnalysis>;
  onSelectObject?: (version: ImageEditorVersion, object: EditorObject, signal: AbortSignal) => Promise<EditorSelection>;
  pending?: boolean;
  statusMessage?: string;
  recoveryError?: string;
  onRetryRecovery?: () => void;
}

export function effectiveEditorVersion(versions: ImageEditorVersion[], favoriteId?: string) {
  return versions.find(version => version.id === favoriteId) ?? versions.at(-1)!;
}
