'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { budgetFetch } from '@/lib/budgetClient';
import { canonicalizeGcsUrl, resolveGcsRefs } from '@/lib/utils/mediaUtils';
import { uploadImageRefToStorage } from '@/lib/utils/uploadImage';
import type { ImageUploadProgress } from '@/lib/utils/imageUploadProgress';
import { compileEditorPrompt, MAX_IMAGE_EDITOR_REFERENCES } from '@/lib/imageEditorReferences';
import { validateMaskDrawing } from '@/lib/maskGeneration';
import { recoverImageEdits, startImageEditRecovery, submitImageEdit } from '@/lib/imageEditTracker';
import { mediaEditorRecoveryKey, mediaEditorTargetKey, type MediaEditorTarget } from '@/lib/mediaImageEdits';
import { favoriteMediaImage, openMediaImageEditor, useMediaImageEditor } from '@/lib/useMediaImageEditor';
import { ImageEditorPreview } from './ImageEditorPreview';
import { EditorLoadScreen } from './ImageEditorEntry';
import type { EditorAnalysis, EditorAnalysisOptions, EditorEditPhase, EditorEditRequest, EditorObject, EditorSelection, ImageEditorVersion } from './types';

export interface MediaImageEditorProps { target: MediaEditorTarget; imageUrl: string; model: string; onClose: () => void; returnLabel?: string; reference?: boolean }
async function post<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await budgetFetch(`/api/image-editor/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Image editing failed. Please try again.'); return result;
}
export function MediaImageEditor({ target, imageUrl, model, onClose, returnLabel = 'Back to images', reference = false }: MediaImageEditorProps) {
  const key = mediaEditorTargetKey(target);
  const { asset, history, pending, error: jobError } = useMediaImageEditor(target, imageUrl);
  const [signed, setSigned] = useState<Map<string,string>>(new Map());
  const [error, setError] = useState('');
  const [bootFailed, setBootFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [status, setStatus] = useState('');
  const [referenceUploadProgress, setReferenceUploadProgress] = useState<{ label: string; progress: ImageUploadProgress }>();
  const [phase, setPhase] = useState<EditorEditPhase>();
  const mounted = useRef(true);
  const analysisCache = useRef(new Map<string, EditorAnalysis>());
  const selectionCache = useRef(new Map<string,{result:EditorSelection;createdAt:number}>());
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let cancelled = false;
    void openMediaImageEditor(target).then(() => { if (!cancelled) setBootFailed(false); }).catch(reason => { if (!cancelled) { setError(reason.message); setBootFailed(true); } });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key,retry]);
  useEffect(() => { if (asset) return startImageEditRecovery(mediaEditorRecoveryKey(asset.id)); }, [asset?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const original = asset?.original_image_url ?? imageUrl;
  const urls = useMemo(() => [original,...history.versions.map(version => version.imageUrl)], [original,history.versions]);
  useEffect(() => {
    let cancelled = false;
    void resolveGcsRefs(urls).then(result => { if (!cancelled) setSigned(result); }).catch(reason => { if (!cancelled) setError(reason.message); });
    return () => { cancelled = true; };
  }, [urls,retry]);
  const display = (url: string) => signed.get(url) ?? (url.startsWith('gcs:') ? '' : url);
  const versions: ImageEditorVersion[] = [{ id:'original', label:'Original', imageUrl:display(original), prompt:'', createdAt:'', colors:{} },
    ...history.versions.map((version,index) => ({ ...version, label:`Edit ${index+1}`, imageUrl:display(version.imageUrl), colors:{} }))];
  const sourceForVersion = useCallback((id: string) => {
    if (id === 'original') return original;
    const version = history.versions.find(version => version.id === id);
    if (!version) throw new Error('This image version is unavailable. Reopen the editor.'); return version.imageUrl;
  }, [original,history.versions]);
  const analyze = useCallback(async (version: ImageEditorVersion, signal: AbortSignal, options?: EditorAnalysisOptions) => {
    if (!asset) throw new Error('Wait for the image to finish loading.');
    const source = sourceForVersion(version.id), cacheKey = canonicalizeGcsUrl(source);
    if (options?.refresh) analysisCache.current.delete(cacheKey);
    const cached = analysisCache.current.get(cacheKey); if (cached) return cached;
    const result = await post<EditorAnalysis|null>('analyze', { assetId:asset.id, versionId:version.id, imageUrl:source, refresh:options?.refresh === true, cacheOnly:options?.cacheOnly === true }, signal);
    if (result && !signal.aborted) {
      analysisCache.current.set(cacheKey,result);
      if (options?.refresh) for (const selectionKey of selectionCache.current.keys()) if (selectionKey.startsWith(`${cacheKey}:`)) selectionCache.current.delete(selectionKey);
    }
    return result;
  }, [asset,sourceForVersion]);
  async function selectObject(versionId: string, object: EditorObject) {
    const source=sourceForVersion(versionId), cacheKey=`${canonicalizeGcsUrl(source)}:${object.id}`;
    const cached=selectionCache.current.get(cacheKey); if(cached && Date.now()-cached.createdAt<5*60_000)return cached.result;
    const result=await post<EditorSelection>('segment',{assetId:asset!.id,imageUrl:source,object},AbortSignal.timeout(240_000));
    selectionCache.current.set(cacheKey,{result,createdAt:Date.now()});return result;
  }
  async function createVersion(edit: EditorEditRequest) {
    if(!asset)throw new Error('Wait for the image to finish loading.');
    if(edit.drawing)validateMaskDrawing(edit.drawing);
    else if(!edit.object || edit.object.id!==edit.objectId)throw new Error('Paint an area or select an object.');
    if(edit.prompt.trim().length<3 || edit.prompt.length>49_000)throw new Error('Enter an edit prompt between 3 and 49,000 characters.');
    const files=edit.referenceFiles??(edit.referenceFile?[edit.referenceFile]:[]);
    if(files.length>MAX_IMAGE_EDITOR_REFERENCES)throw new Error(`Add up to ${MAX_IMAGE_EDITOR_REFERENCES} reference images.`);
    compileEditorPrompt(edit.prompt,edit.promptTags,files.map((_,i)=>`reference-${i}`));
    const source=sourceForVersion(edit.baseVersionId);
    setError('');setPhase('preparing');
    try {
      const referenceImageUrls=[];
      for(const [index,file] of files.entries()){
        if(mounted.current)setStatus(`Uploading reference ${index+1} of ${files.length}…`);
        referenceImageUrls.push(await uploadImageRefToStorage(file, progress => {
          if (mounted.current) setReferenceUploadProgress({ label: `Reference ${index + 1} of ${files.length} · ${file.name}`, progress });
        }));
      }
      if (mounted.current) setReferenceUploadProgress(undefined);
      let selection:EditorSelection|undefined;
      if(!edit.drawing){if(mounted.current){setPhase('refining');setStatus('Refining selection…');}selection=await selectObject(edit.baseVersionId,edit.object!);}
      if(mounted.current){setPhase('generating');setStatus('Generating your edit…');}
      const result=await submitImageEdit({assetId:asset.id,sourceId:asset.source_id,nodeId:asset.node_id,originalImageUrl:original,imageUrl:source,
        baseVersionId:edit.baseVersionId,prompt:edit.prompt,promptTags:edit.promptTags,selectionToken:selection?.selectionToken,drawing:edit.drawing,referenceImageUrls});
      return result.id;
    }finally{if(mounted.current){setPhase(undefined);setStatus('');setReferenceUploadProgress(undefined);}}
  }
  function recover(){setError('');setRetry(value=>value+1);if(asset)void recoverImageEdits(mediaEditorRecoveryKey(asset.id)).catch(reason=>{if(mounted.current)setError(reason.message);});}
  if(!asset)return <EditorLoadScreen imageUrl={imageUrl} returnLabel={returnLabel} onClose={onClose} failed={bootFailed} errorMessage={error} onRetry={recover}/>;
  return <ImageEditorPreview asset={{id:asset.id,title:reference?'Reference image':'Gallery image',model:asset.model||model,originalUrl:display(original),objects:[]}}
    versions={versions} favoriteId={history.favoriteVersionId} previewMode={false} onAnalyze={analyze} onCreateVersion={createVersion}
    layerizeScope={{ assetId: asset.id }}
    onFavorite={id=>{void favoriteMediaImage(asset,id).then(()=>{if(mounted.current)setError('');}).catch(reason=>{if(mounted.current)setError(reason.message);});}}
    onClose={onClose} pending={pending} editPhase={phase} statusMessage={status} referenceUploadProgress={referenceUploadProgress} recoveryError={error||jobError} onRetryRecovery={recover}
    returnLabel={returnLabel} outputLabel={reference?'Reference image':'Image output'}
    outputDescription={reference?'Favorite a version to use it as your reference. Otherwise, the latest edit is used.':'Favorite a version to show it in the gallery and downloads. Otherwise, the latest edit is used.'}
    pendingDescription="You can return to your images while it finishes."/>;
}
