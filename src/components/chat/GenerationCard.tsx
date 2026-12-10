'use client';

import { Copy, Download, Heart, Pencil, Star, Loader2, Play, AlertTriangle, AudioLines } from 'lucide-react';
import { UseImageReferenceButton } from './UseImageReferenceButton';
import { useMediaImageEditor } from '@/lib/useMediaImageEditor';
import { MediaImageEditorEntry } from '@/components/canvas/image-editor/MediaImageEditorEntry';
import { useEffect, useState } from 'react';
import type { Generation } from '@/types';
import { resolveMediaUrl } from '@/lib/utils/mediaUtils';
import { downloadFromUrl } from '@/lib/utils/download';
import { downloadGeneratedImage } from '@/lib/utils/imageDownload';
import { useGenerationLikesStore } from '@/lib/stores/generationLikesStore';
import { getMusicModel, isRawMusicUrl } from '@/lib/api/music';
import styles from './ImageVideo.module.css';

interface GenerationCardProps {
  generation: Generation;
  onClick: () => void;
  onCopyPrompt: (prompt: string) => void;
}

export function getGenerationAspectRatio(gen: Generation): number {
  if (gen.media_type === 'audio') return 1;
  if (gen.width && gen.height && gen.width > 0 && gen.height > 0 && Number.isFinite(gen.width / gen.height)) {
    return gen.width / gen.height;
  }
  const ar = gen.parameters?.aspectRatio;
  if (typeof ar === 'string') {
    const [width, height] = ar.split(':').map(Number);
    if (width > 0 && height > 0 && Number.isFinite(width / height)) return width / height;
  }
  return 1;
}

export function GenerationCard({ generation, onClick, onCopyPrompt }: GenerationCardProps) {
  const [resolvedUrl, setResolvedUrl] = useState('');
  const [editing,setEditing] = useState(false);
  const editable = generation.media_type === 'image' && generation.status === 'completed';
  const {outputUrl,edited} = useMediaImageEditor(editable ? {generationId:generation.id}:undefined,generation.media_url);
  const liked = useGenerationLikesStore(state => state.likedIds.includes(generation.id));
  const toggleLike = useGenerationLikesStore(state => state.toggleLike);
  const isVideo = generation.media_type === 'video';
  const isAudio = generation.media_type === 'audio';
  const pending = generation.status === 'pending' || generation.status === 'processing';
  const failed = generation.status === 'failed';

  useEffect(() => {
    let cancelled = false;
    if (!pending && !failed && outputUrl) {
      resolveMediaUrl(outputUrl).then(url => { if (!cancelled) setResolvedUrl(url); }).catch(() => {});
    }
    return () => { cancelled = true; };
  }, [outputUrl, pending, failed]);

  return (
    <article className={`${styles.tile} ${edited ? styles.editedImage : ''}`} style={{ aspectRatio: getGenerationAspectRatio(generation) }}>
      {pending || failed ? (
        <div className={styles.status} role="status">
          {failed ? <AlertTriangle size={20} style={{ color: 'var(--color-error)' }} /> : <Loader2 size={20} className="animate-spin" />}
          <span>{failed ? 'Generation failed' : 'Generating'}</span>
          {failed && generation.error_message && <span>{generation.error_message}</span>}
          {isAudio && failed && <button onClick={onClick} className={styles.audioDetails}>View details</button>}
        </div>
      ) : (
        <>
          <button className={isAudio ? styles.audioTile : styles.openTile} onClick={onClick} aria-label={`Open ${generation.media_type}: ${generation.prompt || generation.model}`}>
            {isAudio ? <>
              <AudioLines className={styles.audioGlyph} size={40} strokeWidth={1} />
              <span className={styles.audioPrompt}>{generation.prompt || 'Untitled recording'}</span>
              <span className={styles.audioMeta}>{getMusicModel(generation.model)?.name ?? generation.model}{generation.duration_seconds ? ` · ${generation.duration_seconds}s` : ''}</span>
            </> : resolvedUrl && (isVideo ? (
              <video src={resolvedUrl} preload="metadata" muted playsInline />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={resolvedUrl} alt={generation.prompt ?? ''} loading="lazy" />
            ))}
          </button>
          {isAudio && resolvedUrl && <div className={styles.audioPlayer}>
            {isRawMusicUrl(resolvedUrl)
              ? <span>Raw audio · download to listen</span>
              : <audio src={resolvedUrl} controls preload="none" aria-label={`Play ${generation.prompt || 'recording'}`} />}
          </div>}
          {isVideo && <Play size={30} className={styles.play} />}
          {edited && <Star className={styles.editedStar} size={24} fill="currentColor" strokeWidth={0} aria-label="Edited image"/>}
          <div className={styles.tileActions}>
            <button onClick={() => toggleLike(generation.id)} aria-pressed={liked} title={liked ? 'Unlike' : 'Like'} aria-label={liked ? 'Unlike' : 'Like'}><Heart size={15} fill={liked ? 'currentColor' : 'none'} /></button>
            <div className={styles.editDownload}>{editable && <button className={styles.editImage} onClick={()=>setEditing(true)} title="Edit image" aria-label="Edit image"><Pencil size={15}/></button>}
            <button onClick={() => (generation.media_type === 'image' ? downloadGeneratedImage : downloadFromUrl)(resolvedUrl, `canvasflow-${generation.id.slice(0, 8)}`)} disabled={!resolvedUrl} title="Download" aria-label="Download"><Download size={15} /></button></div>
            <button onClick={() => onCopyPrompt(generation.prompt ?? '')} disabled={!generation.prompt} title="Copy prompt" aria-label="Copy prompt"><Copy size={15} /></button>
            {editable && <UseImageReferenceButton url={outputUrl} compact/>}
          </div>
        </>
      )}
      {editing && <MediaImageEditorEntry target={{generationId:generation.id}} imageUrl={resolvedUrl||generation.media_url} model={generation.model} returnLabel="Back to Image & Video" onClose={()=>setEditing(false)}/>}
    </article>
  );
}
