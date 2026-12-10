'use client';

import { useState, type SyntheticEvent } from 'react';
import { Download, Pencil, Star, X } from 'lucide-react';
import { CanvasImage } from '@/components/canvas/CanvasMedia';
import { useCanvasReadOnly } from '@/components/canvas/CanvasGenerationPreview';
import { EDITED_IMAGE_COLOR, hasImageEdits, resolveEditedImageUrl, type ImageEditHistory } from '@/lib/imageEdits';
import { downloadFromUrl } from '@/lib/utils/download';
import { cn } from '@/lib/utils/cn';
import { ImageEditorEntry } from './ImageEditorEntry';
import glassStyles from '../nodes/ImageGenerationGlass.module.css';

/** Uploaded images retain their original URL while edits/favorites control the output. */
export function EditableInputImage({ nodeId, originalUrl, histories, onLoad, onRemove, removeLabel }: {
  nodeId: string; originalUrl: string; histories?: ImageEditHistory[];
  onLoad: (event: SyntheticEvent<HTMLImageElement>) => void; onRemove: () => void; removeLabel: string;
}) {
  const [editing, setEditing] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const readOnly = useCanvasReadOnly();
  const edited = hasImageEdits(histories, originalUrl);
  const imageUrl = resolveEditedImageUrl(histories, originalUrl);
  return <>
    <div className={cn(glassStyles.mediaFrame, glassStyles.mediaCheckered)} style={edited ? { borderColor: EDITED_IMAGE_COLOR } : undefined}>
      <CanvasImage src={imageUrl} alt="Input" className="w-full block nodrag" style={{ height: 'auto' }} draggable={false} onLoad={onLoad} />
      {edited && <span className="absolute top-2 left-2 pointer-events-none" aria-label="Image has been edited" title="Edited image"
        style={{ color: EDITED_IMAGE_COLOR, filter: 'drop-shadow(0 1px 3px #0008)' }}><Star size={15} fill="currentColor" strokeWidth={0} /></span>}
      {!readOnly && <button className={cn(glassStyles.mediaAction, 'nodrag')} onClick={onRemove} aria-label={removeLabel}><X size={12} /></button>}
      {!readOnly && <button className={cn(glassStyles.mediaAction, 'nodrag nopan')} style={{ top: 'auto', bottom: 8, right: 40 }}
        aria-label="Edit image" title="Edit image" onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); setEditing(true); }}><Pencil size={13} /></button>}
      <button className={cn(glassStyles.mediaAction, 'nodrag nopan')} style={{ top: 'auto', bottom: 8 }} aria-label="Download image" title="Download image" disabled={downloading}
        onClick={async event => {
          event.stopPropagation(); setDownloading(true); setError('');
          try { await downloadFromUrl(imageUrl, 'canvas-image'); }
          catch { setError('Could not download the image. Please try again.'); }
          finally { setDownloading(false); }
        }}><Download size={13} /></button>
    </div>
    {error && <p role="alert" className={glassStyles.helperText}>{error}</p>}
    {editing && !readOnly && <ImageEditorEntry nodeId={nodeId} originalImageUrl={originalUrl} model="Uploaded image" onClose={() => setEditing(false)} />}
  </>;
}
