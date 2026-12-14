'use client';

import { budgetFetch as fetch } from '@/lib/budgetClient';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFlowStore } from '@/lib/stores/flowStore';
import { canonicalizeGcsUrl, resolveGcsRefs, resolveMediaUrl } from '@/lib/utils/mediaUtils';
import { uploadImageRefToStorage } from '@/lib/utils/uploadImage';
import type { ImageUploadProgress } from '@/lib/utils/imageUploadProgress';
import { getImageEditHistory, ORIGINAL_IMAGE_VERSION_ID } from '@/lib/imageEdits';
import { recoverImageEdits, setNodeImageEditFavorite, submitImageEdit, useImageEditJobs } from '@/lib/imageEditTracker';
import { compileEditorPrompt, MAX_IMAGE_EDITOR_REFERENCES } from '@/lib/imageEditorReferences';
import type { ImageEditableNodeData } from '@/lib/imageEdits';
import { validateMaskDrawing } from '@/lib/maskGeneration';
import { ImageEditorPreview } from './ImageEditorPreview';
import type { EditorAnalysis, EditorAnalysisOptions, EditorEditPhase, EditorEditRequest, EditorObject, EditorSelection, ImageEditorVersion } from './types';

const EMPTY_VERSIONS: never[] = [];

async function postEditor<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch(`/api/image-editor/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Image ${path} failed. Please try again.`);
  return result as T;
}

/** Connects the editor presentation to saved canvas state and queue recovery. */
export function ImageEditor({ nodeId, originalImageUrl, model, onClose }: {
  nodeId: string; originalImageUrl: string; model: string; onClose: () => void;
}) {
  const flowId = useFlowStore(state => state.currentFlow?.id);
  const histories = useFlowStore(state => (state.nodes.find(node => node.id === nodeId)?.data as ImageEditableNodeData | undefined)?.imageEdits);
  const history = getImageEditHistory(histories, originalImageUrl);
  const savedVersions = history?.versions ?? EMPTY_VERSIONS;
  const jobs = useImageEditJobs(flowId, nodeId, originalImageUrl);
  const [signed, setSigned] = useState<Map<string, string>>(new Map());
  const [hostError, setHostError] = useState('');
  const [status, setStatus] = useState('');
  const [referenceUploadProgress, setReferenceUploadProgress] = useState<{ label: string; progress: ImageUploadProgress }>();
  const [editPhase, setEditPhase] = useState<EditorEditPhase>();
  const analysisCache = useRef(new Map<string, EditorAnalysis>());
  const selectionCache = useRef(new Map<string, { result: EditorSelection; createdAt: number }>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const imageUrls = useMemo(() => [originalImageUrl, ...savedVersions.map(version => version.imageUrl)], [originalImageUrl, savedVersions]);
  useEffect(() => {
    let cancelled = false;
    void resolveGcsRefs(imageUrls).then(values => {
      if (!cancelled) setSigned(values);
    }).catch(error => { if (!cancelled) setHostError(error instanceof Error ? error.message : 'Could not load image versions.'); });
    return () => { cancelled = true; };
  }, [imageUrls]);

  const displayUrl = (url: string) => signed.get(url) ?? (url.startsWith('gcs:') ? '' : url);
  const versions: ImageEditorVersion[] = [
    { id: ORIGINAL_IMAGE_VERSION_ID, label: 'Original', imageUrl: displayUrl(originalImageUrl), prompt: '', createdAt: '', colors: {} },
    ...savedVersions.map((version, index) => ({ ...version, label: `Edit ${index + 1}`, imageUrl: displayUrl(version.imageUrl), colors: {} })),
  ];

  const requireFlow = useCallback(() => {
    if (!flowId || useFlowStore.getState().currentFlow?.id !== flowId) throw new Error('Save this flow before editing an image.');
    if (!useFlowStore.getState().nodes.some(node => node.id === nodeId)) throw new Error('The image node is no longer on this canvas.');
    return flowId;
  }, [flowId, nodeId]);

  const sourceForVersion = useCallback((versionId: string) => {
    if (versionId === ORIGINAL_IMAGE_VERSION_ID) return originalImageUrl;
    const data = useFlowStore.getState().nodes.find(node => node.id === nodeId)?.data as ImageEditableNodeData | undefined;
    const version = getImageEditHistory(data?.imageEdits, originalImageUrl)?.versions.find(item => item.id === versionId);
    if (!version) throw new Error('This image version is no longer available. Reopen the editor.');
    return version.imageUrl;
  }, [nodeId, originalImageUrl]);

  const analyze = useCallback(async (version: ImageEditorVersion, signal: AbortSignal, options?: EditorAnalysisOptions): Promise<EditorAnalysis | null> => {
    const sourceId = requireFlow();
    const imageUrl = sourceForVersion(version.id);
    const key = canonicalizeGcsUrl(imageUrl);
    if (options?.refresh) analysisCache.current.delete(key);
    const cached = analysisCache.current.get(key);
    if (cached) return cached;
    const result = await postEditor<EditorAnalysis | null>('analyze', {
      sourceId, nodeId, versionId: version.id, imageUrl: await resolveMediaUrl(imageUrl), refresh: options?.refresh === true,
      cacheOnly: options?.cacheOnly === true,
    }, signal);
    if (!signal.aborted && result) {
      analysisCache.current.set(key, result);
      if (options?.refresh) {
        for (const selectionKey of selectionCache.current.keys()) {
          if (selectionKey.startsWith(`${key}:`)) selectionCache.current.delete(selectionKey);
        }
      }
    }
    return result;
  }, [requireFlow, sourceForVersion, nodeId]);

  const selectObject = useCallback(async (versionId: string, object: EditorObject, signal: AbortSignal): Promise<EditorSelection> => {
    const sourceId = requireFlow();
    const imageUrl = sourceForVersion(versionId);
    const key = `${canonicalizeGcsUrl(imageUrl)}:${object.id}`;
    const cached = selectionCache.current.get(key);
    // Refresh short-lived credentials periodically; the server reuses the durable mask.
    if (cached && Date.now() - cached.createdAt < 5 * 60_000) return cached.result;
    const result = await postEditor<EditorSelection>('segment', { sourceId, nodeId, imageUrl: await resolveMediaUrl(imageUrl), object }, signal);
    if (!signal.aborted) selectionCache.current.set(key, { result, createdAt: Date.now() });
    return result;
  }, [requireFlow, sourceForVersion, nodeId]);

  const createVersion = useCallback(async (edit: EditorEditRequest) => {
    const sourceId = requireFlow();
    if (edit.drawing) validateMaskDrawing(edit.drawing);
    else if (!edit.object || edit.object.id !== edit.objectId) throw new Error('Paint an area or select an object before generating an edit.');
    if (edit.prompt.trim().length < 3 || edit.prompt.length > 49_000) throw new Error('Enter an edit prompt between 3 and 49,000 characters.');
    const imageUrl = sourceForVersion(edit.baseVersionId);
    const referenceFiles = edit.referenceFiles ?? (edit.referenceFile ? [edit.referenceFile] : []);
    if (referenceFiles.length > MAX_IMAGE_EDITOR_REFERENCES) throw new Error(`Add up to ${MAX_IMAGE_EDITOR_REFERENCES} reference images per edit.`);
    // Validate reference pins before uploading or purchasing a selection.
    compileEditorPrompt(edit.prompt, edit.promptTags, referenceFiles.map((_, index) => `reference-${index}`));
    setHostError('');
    try {
      if (mounted.current) setEditPhase('preparing');
      const referenceImageUrls: string[] = [];
      for (const [index, referenceFile] of referenceFiles.entries()) {
        if (mounted.current) setStatus(`Uploading reference ${index + 1} of ${referenceFiles.length}…`);
        referenceImageUrls.push(await uploadImageRefToStorage(referenceFile, progress => {
          if (mounted.current) setReferenceUploadProgress({ label: `Reference ${index + 1} of ${referenceFiles.length} · ${referenceFile.name}`, progress });
        }));
      }
      if (mounted.current) setReferenceUploadProgress(undefined);
      requireFlow();
      let selection: EditorSelection | undefined;
      if (!edit.drawing) {
        if (mounted.current) { setEditPhase('refining'); setStatus('Refining selection…'); }
        selection = await selectObject(edit.baseVersionId, edit.object!, new AbortController().signal);
      }
      requireFlow();
      if (mounted.current) { setEditPhase('generating'); setStatus('Generating your edit…'); }
      const result = await submitImageEdit({
        sourceId, nodeId, originalImageUrl, imageUrl, baseVersionId: edit.baseVersionId,
        prompt: edit.prompt, promptTags: edit.promptTags, selectionToken: selection?.selectionToken, drawing: edit.drawing, referenceImageUrls,
      });
      return result.id;
    // Keep successful masks cached even if the subsequent generation fails.
    } finally { if (mounted.current) { setStatus(''); setEditPhase(undefined); setReferenceUploadProgress(undefined); } }
  }, [requireFlow, sourceForVersion, selectObject, nodeId, originalImageUrl]);

  function favorite(versionId?: string) {
    try { setNodeImageEditFavorite(requireFlow(), nodeId, originalImageUrl, versionId); setHostError(''); }
    catch (error) { setHostError(error instanceof Error ? error.message : 'Could not favorite this version.'); }
  }

  function retryRecovery() {
    try {
      const sourceId = requireFlow();
      setHostError('');
      void recoverImageEdits(sourceId).catch(error => {
        if (mounted.current) setHostError(error instanceof Error ? error.message : 'Could not check edit status.');
      });
      void resolveGcsRefs(imageUrls).then(values => { if (mounted.current) setSigned(values); }).catch(() => {});
    } catch (error) { setHostError(error instanceof Error ? error.message : 'Could not check edit status.'); }
  }

  return <ImageEditorPreview
    asset={{ id: canonicalizeGcsUrl(originalImageUrl), title: 'Generated image', model, originalUrl: displayUrl(originalImageUrl), objects: [] }}
    versions={versions} favoriteId={history?.favoriteVersionId} previewMode={false}
    layerizeScope={flowId ? { sourceId: flowId, nodeId } : undefined}
    onAnalyze={analyze} onCreateVersion={createVersion}
    onFavorite={favorite} onClose={onClose} pending={jobs.pending} statusMessage={status} editPhase={editPhase} referenceUploadProgress={referenceUploadProgress}
    recoveryError={hostError || jobs.error} onRetryRecovery={retryRecovery}
  />;
}
