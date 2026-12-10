'use client';

import { Component, lazy, Suspense, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, X } from 'lucide-react';
import styles from './ImageEditorPreview.module.css';

interface EditorEntryProps {
  nodeId: string;
  originalImageUrl: string;
  model: string;
  onClose: () => void;
}

const loadEditor = () => import('./ImageEditor').then(module => ({ default: module.ImageEditor }));

export function EditorLoadScreen({ failed = false, onRetry, onClose, imageUrl, errorMessage, returnLabel = "Back to canvas" }: {
  failed?: boolean; onRetry?: () => void; onClose: () => void; imageUrl?: string; returnLabel?: string; errorMessage?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    ref.current?.focus();
    return () => { document.body.style.overflow = overflow; previous?.focus(); };
  }, []);
  return createPortal(<div ref={ref} role="dialog" aria-modal="true" aria-label="Image editor" tabIndex={-1}
    className={`${failed ? styles.entryBackdrop : styles.editor} nodrag nopan nowheel`}
    onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
    onWheel={event => event.stopPropagation()} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') onClose();
      if (event.key === 'Tab') {
        const buttons = ref.current!.querySelectorAll<HTMLButtonElement>('button');
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
    {!failed ? <>
      <div className={styles.ambient} style={{ backgroundImage: imageUrl && !imageUrl.startsWith('gcs:') ? `url("${imageUrl}")` : undefined }} />
      <div className={styles.shade} />
      <header className={styles.header}><div className={styles.headerLeft}>
        <button className={styles.iconButton} aria-label={returnLabel} onClick={onClose}><ArrowLeft size={21} /></button>
        <div><strong>Image editor</strong><span>Editing with Nano Banana 3</span></div>
      </div></header>
    </> : <div className={styles.entryPanel}>
      <button className={styles.entryClose} type="button" aria-label={returnLabel} onClick={onClose}><X size={20}/></button>
      <h2>Could not open the image editor</h2><p>{errorMessage || 'Your image is unchanged. Try opening the editor again.'}</p><button className={styles.entryRetry} type="button" onClick={onRetry}>Try again</button>
    </div>}
  </div>, document.body);
}

/** A failed editor chunk must never take down the surrounding canvas. */
export class ImageEditorEntry extends Component<EditorEntryProps, { failed: boolean }> {
  state = { failed: false };
  private Editor = lazy(loadEditor);

  static getDerivedStateFromError() { return { failed: true }; }

  private retry = () => {
    // React.lazy remembers rejected imports, so retry needs a new lazy instance.
    this.Editor = lazy(loadEditor);
    this.setState({ failed: false });
  };

  render() {
    if (this.state.failed) return <EditorLoadScreen failed onRetry={this.retry} onClose={this.props.onClose}/>;
    const Editor = this.Editor;
    return <Suspense fallback={<EditorLoadScreen onClose={this.props.onClose} imageUrl={this.props.originalImageUrl}/>}><Editor {...this.props}/></Suspense>;
  }
}
