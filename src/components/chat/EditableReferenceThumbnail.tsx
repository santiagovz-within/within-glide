'use client';
import { useEffect, useState } from 'react';
import { Pencil, Star, X, Loader2 } from 'lucide-react';
import { useMediaImageEditor } from '@/lib/useMediaImageEditor';
import { resolveMediaUrl } from '@/lib/utils/mediaUtils';
import { MediaImageEditorEntry } from '@/components/canvas/image-editor/MediaImageEditorEntry';
import styles from './ImageVideo.module.css';

export function EditableReferenceThumbnail({ url, index, sessionId, onRemove, label }: {
  url: string; index: number; sessionId?: string; onRemove: () => void; label?: string;
}) {
  const target = { imageUrl:url, sessionId };
  const { outputUrl, edited, pending } = useMediaImageEditor(target,url);
  const [resolved,setResolved]=useState('');
  const [editing,setEditing]=useState(false);
  const title=label??`Reference ${index+1}`;
  useEffect(()=>{let cancelled=false;void resolveMediaUrl(outputUrl).then(value=>{if(!cancelled)setResolved(value);}).catch(()=>{});return()=>{cancelled=true;};},[outputUrl]);
  return <div className={styles.referenceItem}>
    <div className={`${styles.reference} ${styles.editableReference} ${edited?styles.editedImage:''}`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {resolved&&<img src={resolved} alt={title}/>}
      {edited&&<Star className={styles.referenceStar} size={12} fill="currentColor" strokeWidth={0} aria-label="Edited image"/>}
      <button className={styles.referenceRemove} onClick={onRemove} title={`Remove ${title.toLowerCase()}`} aria-label={`Remove ${title.toLowerCase()}`}><X size={11}/></button>
      <button className={styles.referenceEdit} onClick={()=>setEditing(true)} title={`Edit ${title.toLowerCase()}`} aria-label={`Edit ${title.toLowerCase()}`}>
        {pending?<Loader2 size={13} className="animate-spin"/>:<Pencil size={13}/>}
      </button>
    </div>
    <span>{title}</span>
    {editing&&<MediaImageEditorEntry target={target} imageUrl={resolved||url} model="Uploaded image" reference returnLabel="Back to Image & Video" onClose={()=>setEditing(false)}/>}
  </div>;
}
