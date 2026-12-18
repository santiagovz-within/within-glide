'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Position, type NodeProps } from '@xyflow/react';
import { Check, CircleUserRound, ImagePlus, Link2, LoaderCircle, RotateCcw, UserRoundPlus, X } from 'lucide-react';
import Image from 'next/image';
import { useDropzone } from 'react-dropzone';
import type { CreateCharacterNodeData } from '@/types';
import { useFlowStore } from '@/lib/stores/flowStore';
import { useHiggsfieldOptions } from '@/lib/useHiggsfieldOptions';
import { useCharacterTraining } from '@/lib/higgsfield/useCharacterTraining';
import { MAX_CHARACTER_PHOTOS } from '@/lib/characterNodes';
import { ACCEPTED_IMAGE_TYPES } from '@/lib/utils/constants';
import { uploadImageToStorage } from '@/lib/utils/uploadImage';
import { canonicalizeGcsUrl, isGcsRef, resolveMediaAsset } from '@/lib/utils/mediaUtils';
import { cn } from '@/lib/utils/cn';
import { useCanvasReadOnly } from '../CanvasGenerationPreview';
import { getReferenceVideoInputs, REFERENCE_IMAGE_HANDLE } from '../referenceVideoInputs';
import { DisconnectInputButton } from './DisconnectInputButton';
import { HiggsfieldCredits } from './HiggsfieldCredits';
import { NodeWrapper } from './NodeWrapper';
import { PORT_COLORS, TypedHandle } from './TypedHandle';
import glass from './ImageGenerationGlass.module.css';

const MIN_PHOTOS = 5;
const MAX_PHOTO_BYTES = 64 * 1024 * 1024;

interface CharacterFormProps {
  data: CreateCharacterNodeData;
  updateData: (patch: Partial<CreateCharacterNodeData>) => void;
  training: ReturnType<typeof useCharacterTraining>;
  references: { url?: string; edgeId: string }[];
  readOnly: boolean;
  gcsOnly: boolean;
  standalone?: boolean;
  selected?: boolean;
}

// The same form runs outside React Flow, where the canvas zoom and image loader are inactive.
function CharacterPhoto({ url, alt, large }: { url?: string; alt: string; large?: boolean }) {
  const [source, setSource] = useState<{ primary: string; original: string }>();
  useEffect(() => {
    if (!url) return;
    let active = true;
    void resolveMediaAsset(url, 'image').then(asset => {
      if (!active || isGcsRef(asset.original)) return;
      const preview = large ? asset.variants?.[512] : asset.thumbnail;
      setSource({ primary: preview ?? asset.original, original: asset.original });
    });
    return () => { active = false; };
  }, [url, large]);
  return source ? (
    <Image src={source.primary} alt={alt} unoptimized fill draggable={false} className="object-cover"
      referrerPolicy="no-referrer" onError={() => setSource(source.primary !== source.original
        ? { ...source, primary: source.original } : undefined)} />
  ) : <CircleUserRound aria-label={url ? 'Photo preview unavailable' : 'Waiting for connected photo'} size={20} opacity={0.5} />;
}

export function CreateCharacterNode({ data, selected, id }: NodeProps & { data: CreateCharacterNodeData }) {
  const flow = useFlowStore(state => state.currentFlow);
  const nodes = useFlowStore(state => state.nodes);
  const edges = useFlowStore(state => state.edges);
  const readOnly = useCanvasReadOnly() || !flow;
  const gcsOnly = !!flow?.is_gcs_only;
  const updateData = useCallback((patch: Partial<CreateCharacterNodeData>) => {
    if (readOnly || useFlowStore.getState().currentFlow?.id !== flow?.id) return;
    useFlowStore.getState().updateNodeData(id, patch);
  }, [flow?.id, id, readOnly]);
  const training = useCharacterTraining({
    data, updateData, sourceType: 'canvas', sourceId: flow?.id ?? '', nodeId: id, enabled: !readOnly && !gcsOnly,
  });
  return <CharacterForm data={data} updateData={updateData} training={training} selected={selected}
    readOnly={readOnly} gcsOnly={gcsOnly} references={getReferenceVideoInputs(id, nodes, edges).images} />;
}

export function CharacterForm({ data, updateData, training, references, readOnly, gcsOnly, standalone, selected }: CharacterFormProps) {
  const completed = data.status === 'completed';
  const processing = data.status === 'processing';
  const failed = data.status === 'error';
  const connection = useHiggsfieldOptions(!readOnly && !gcsOnly && !completed, 'connection');
  const [uploadMessage, setUploadMessage] = useState<string>();
  const [uploadError, setUploadError] = useState<string>();
  const [approved, setApproved] = useState<string>();
  const uploadRequest = useRef(0);
  const uploads = data.photoUrls ?? [];
  const photos = [...uploads, ...references.map(item => item.url)];
  const urls = photos.filter((url): url is string => !!url);
  const remaining = MAX_CHARACTER_PHOTOS - photos.length;
  const name = data.name.trim();
  const editable = !readOnly && !gcsOnly && !processing && !completed && !failed && !training.busy && !training.recovering;
  const connected = connection.connected && !connection.loading && !connection.error;
  const canUpload = editable && connected && !uploadMessage && remaining > 0;
  const canonical = urls.map(canonicalizeGcsUrl);
  const warning = remaining < 0 ? 'Remove extra photos to keep the total at 20 or fewer.'
    : urls.length !== photos.length ? 'Wait for the connected images or disconnect the empty inputs.'
    : new Set(canonical).size !== urls.length ? 'Remove duplicate photos before training.' : null;
  // Approval belongs to this particular name and batch, including upstream image versions.
  const consentKey = JSON.stringify([name, ...canonical]);
  const ready = editable && connected && !uploadMessage && !warning && !!name && name.length <= 80 && urls.length >= MIN_PHOTOS;
  const consented = ready && approved === consentKey;
  const snapshot = data.trainingPhotos?.length ? data.trainingPhotos : urls;
  const preview = (completed && data.previewUrl) || snapshot[0];

  useEffect(() => () => { uploadRequest.current++; }, [editable]);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    accept: ACCEPTED_IMAGE_TYPES, maxSize: MAX_PHOTO_BYTES, maxFiles: Math.max(0, remaining),
    disabled: !canUpload, noDragEventsBubbling: true,
    async onDrop(files, rejected) {
      if (!canUpload) return;
      if (rejected.length || files.length > remaining) {
        const tooMany = files.length + rejected.length > remaining;
        setUploadError(tooMany ? `Add up to ${remaining} more photo${remaining === 1 ? '' : 's'}.`
          : 'Choose JPEG, PNG or WebP photos up to 64 MiB each.');
        return;
      }
      if (!files.length) return;
      setApproved(undefined);
      setUploadError(undefined);
      const request = ++uploadRequest.current;
      const next = [...uploads];
      let failures = 0;
      // Bound image decoding and direct uploads, and retain successful files if one fails.
      for (let i = 0; i < files.length; i += 3) {
        setUploadMessage(files.length === 1 ? 'Uploading photo…' : `Uploading photos · ${i} of ${files.length} complete`);
        const batch = await Promise.allSettled(files.slice(i, i + 3).map(file => uploadImageToStorage(file)));
        if (request !== uploadRequest.current) { setUploadMessage(undefined); return; }
        for (const result of batch) {
          if (result.status === 'fulfilled') next.push(result.value);
          else failures++;
        }
        updateData({ photoUrls: [...next] });
      }
      setUploadMessage(undefined);
      if (failures) setUploadError(`${failures} photo${failures === 1 ? '' : 's'} failed to upload. Try adding them again.`);
    },
  });

  function train() {
    if (!consented) return;
    setApproved(undefined);
    training.train(urls);
  }

  function reset() {
    setApproved(undefined);
    setUploadError(undefined);
    training.reset();
  }

  const locked = !editable || !!uploadMessage;
  const footer = !readOnly && (
    <div className={glass.footerStack}>
      {!completed && (gcsOnly || !connected) && <HiggsfieldCredits options={connection} gcsOnly={gcsOnly} />}
      {training.message && <p className="nodrag text-[11px] leading-4" role="status">{training.message}</p>}
      {!gcsOnly && (completed || failed ? (
        <button type="button" className={cn(glass.glassSurface, glass.button, glass.footerControl, 'nodrag disabled:opacity-40')}
          onClick={reset} disabled={training.busy || training.recovering}>
          <span className={cn(glass.glassContent, glass.buttonContent)}><RotateCcw size={12} />{completed ? 'Create another character' : 'Review inputs'}</span>
        </button>
      ) : !processing && (
        <button type="button" className={cn(glass.glassSurface, glass.button, glass.generateButton, 'nodrag disabled:opacity-40')}
          disabled={!consented} onClick={train}>
          <span className={cn(glass.glassContent, glass.buttonContent)}>
            {training.busy || training.recovering ? <LoaderCircle className="animate-spin" size={13} /> : <UserRoundPlus size={13} />}
            {training.recovering ? 'Checking training…' : training.busy ? 'Starting training…' : 'Train character'}
          </span>
        </button>
      ))}
    </div>
  );

  const content = (
    <div className="flex w-full min-w-0 flex-col gap-2.5 text-[11px] leading-4 text-[#fff]">
      <div className="flex items-center gap-1.5 font-semibold">
        <Image src="/node-icons/higgsfield.png" unoptimized width={15} height={15} alt="" draggable={false} />
        Higgsfield Soul 2
      </div>
      {completed || processing ? (
        <>
          {preview && <div className="relative grid aspect-square w-full place-items-center overflow-hidden rounded-[10px] bg-[#151516]">
            <CharacterPhoto key={preview} url={preview} large alt={completed && data.previewUrl ? name : 'Training reference photo'} />
            {(!completed || !data.previewUrl) && <span className="absolute bottom-2 left-2 rounded-md bg-black/70 px-2 py-1 text-[10px]">Reference photo</span>}
          </div>}
          <div className="flex min-w-0 items-center gap-2" role="status">
            {completed ? <Check size={15} className="shrink-0 text-emerald-400" /> : <LoaderCircle size={15} className="shrink-0 animate-spin" />}
            <span className="break-all font-semibold">{completed ? `${name} is ready in Soul 2` : `Training ${name}…`}</span>
          </div>
        </>
      ) : (
        <>
          <label className="flex flex-col gap-1.5">
            <span className={glass.microLabel}>Character name</span>
            <span className={cn(glass.glassSurface, glass.promptSurface)}>
              <input type="text" placeholder="Enter a name" maxLength={80} value={data.name} disabled={locked}
                className={cn(glass.glassContent, glass.promptContent, 'nodrag nopan rounded-lg focus-visible:outline-1')}
                onChange={event => { setApproved(undefined); updateData({ name: event.target.value }); }} />
            </span>
          </label>
          <div>
            <div className="flex items-center justify-between">
              <span className={glass.microLabel}>Training photos</span>
              <span className="tabular-nums text-[#bbb]">{urls.length} / {MAX_CHARACTER_PHOTOS}</span>
            </div>
            <p className="mt-1 text-[#bbb]">Use 5–20 clear photos of the same person from different angles.</p>
          </div>
          {photos.length > 0 && <div className="grid grid-cols-5 gap-1.5">
            {photos.map((url, i) => {
              const edge = references[i - uploads.length];
              const label = `photo ${i + 1}`;
              return <div key={edge?.edgeId ?? `${url}-${i}`} className="relative grid aspect-square place-items-center overflow-hidden rounded-md bg-[#333]">
                <CharacterPhoto key={url} url={url} alt={`Training ${label}`} />
                {edge && <Link2 size={14} aria-label="Connected image" className="absolute bottom-1 left-1 rounded bg-black/70 p-px" />}
                {!locked && (edge ? !standalone && (
                  <DisconnectInputButton edgeId={edge.edgeId} label={label} style={{ position: 'absolute', right: 1, top: 1, width: 18, height: 18, background: 'rgba(0,0,0,.65)' }} />
                ) : (
                  <button type="button" aria-label={`Remove ${label}`} className="nodrag nopan absolute top-px right-px grid size-[18px] place-items-center rounded bg-black/65 hover:bg-black"
                    onClick={() => { setApproved(undefined); setUploadError(undefined); updateData({ photoUrls: uploads.filter((_, index) => index !== i) }); }}>
                    <X size={12} />
                  </button>
                ))}
              </div>;
            })}
          </div>}
          {canUpload && <div {...getRootProps({ role: 'button', 'aria-label': 'Add training photos' })}
            className={cn(glass.dropzone, isDragActive && glass.dropzoneActive, 'nodrag nopan')}
            style={photos.length ? { minHeight: 40, padding: 8, flexDirection: 'row' } : undefined}>
            <input {...getInputProps()} />
            <ImagePlus size={photos.length ? 14 : 18} aria-hidden />
            <span className={glass.dropzoneTitle}>{isDragActive ? 'Drop photos here' : photos.length ? 'Add more photos' : 'Drop photos or click to upload'}</span>
            {!photos.length && <span className={glass.dropzoneHint}>JPEG, PNG, WebP · Up to 64 MiB each</span>}
          </div>}
          {uploadMessage && <p role="status" className="flex items-center gap-2"><LoaderCircle size={14} className="animate-spin" />{uploadMessage}</p>}
          {(uploadError || warning || failed) && <p className="break-words text-red-300" role="alert">
            {failed ? data.errorMessage || 'Character training failed.' : uploadError || warning}
          </p>}
          {!readOnly && !gcsOnly && !failed && connected && (
            <label className="nodrag nopan flex items-start gap-2 border-t border-[#ffffff1a] pt-2.5 text-[#ccc]">
              <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 accent-purple-500" checked={consented} disabled={!ready}
                onChange={event => setApproved(event.target.checked ? consentKey : undefined)} />
              <span>Training sends these photos to Higgsfield. Anyone with access to the shared Higgsfield workspace can view the saved photos and character. I have permission and approve the estimated charge of <strong className="whitespace-nowrap text-[#fff]">25 Higgsfield credits</strong>.</span>
            </label>
          )}
        </>
      )}
    </div>
  );

  if (standalone) return <div className={cn(glass.nodeShell, glass.glassSurface, glass.nodeSurface, glass.nodeCard, 'w-full text-[#fff]')}>
    <div className={cn(glass.glassContent, glass.nodeContent)}>{content}{footer}</div>
  </div>;
  return (
    <NodeWrapper title="Create Character" icon={<UserRoundPlus size={14} />} selected={selected}
      minWidth={320} accentColor={PORT_COLORS.image} titlePosition="outside" appearance="imageGenerationGlass" footer={footer}>
      {content}
      <TypedHandle type="target" position={Position.Left} id={REFERENCE_IMAGE_HANDLE} portType="image"
        connected={references.length > 0} disabled={locked || remaining <= 0} offset="50%"
        disabledReason={remaining <= 0 ? 'Use up to 20 photos' : 'Training inputs are locked'} />
    </NodeWrapper>
  );
}
