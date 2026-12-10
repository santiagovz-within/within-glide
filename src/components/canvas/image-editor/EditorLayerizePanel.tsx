'use client';

/* eslint-disable @next/next/no-img-element -- Layer previews are signed image URLs. */
import { useEffect, useRef, useState } from 'react';
import { Download, Layers, LoaderCircle } from 'lucide-react';
import { budgetFetch } from '@/lib/budgetClient';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';
import { downloadAllFromUrls, downloadFromUrl } from '@/lib/utils/download';
import type { EditableLayer } from '@/lib/layerize';
import type { ImageEditorVersion } from './types';
import { EditorSelect } from './EditorSelect';
import styles from './ImageEditorPreview.module.css';

export type EditorLayerizeScope = { assetId: string } | { sourceId: string; nodeId: string };
export interface LayerPreview { versionId: string; url: string; label: string }
interface LayerResult { status: string; requestId?: string; layers?: EditableLayer[]; imageUrl?: string; error?: string }

async function read(response: Response): Promise<LayerResult | null> {
  const result = await response.json();
  if (!response.ok) throw new Error(result?.error || 'Could not load layers. Please try again.');
  if (result?.status === 'failed') throw new Error(result.error || 'Layerize failed. Please try again.');
  return result;
}

export function EditorLayerizePanel({ scope, versions, version, disabled, onVersion, onPreview }: {
  scope?: EditorLayerizeScope; versions: ImageEditorVersion[]; version: ImageEditorVersion; disabled: boolean;
  onVersion: (id: string) => void; onPreview: (preview: LayerPreview | undefined) => void;
}) {
  const [numLayers, setNumLayers] = useState(4);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LayerResult>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [downloading, setDownloading] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const [requestId, setRequestId] = useState<string>();
  const source = canonicalizeGcsUrl(version.imageUrl);
  const scopeKey = JSON.stringify(scope);

  async function poll(id: string, signal: AbortSignal) {
    setRequestId(id);
    for (let attempt = 0; attempt < 200; attempt++) {
      const data = await read(await budgetFetch(`/api/fal/layerize/status/${encodeURIComponent(id)}`, { signal }));
      if (signal.aborted) return;
      if (data?.status === 'completed') {
        if (!data.layers?.length || !data.imageUrl) throw new Error('Layerize returned no layers.');
        setResult(data); return;
      }
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, 3000);
        signal.addEventListener('abort', finish, { once: true });
      });
      signal.throwIfAborted();
    }
    throw new Error('Layerize is still running. Check status to retrieve this request.');
  }

  useEffect(() => {
    const controller = new AbortController();
    operation.current = controller;
    void (async () => {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      setChecking(true); setBusy(false); setResult(undefined); setError(''); setSelected(undefined); setRequestId(undefined); onPreview(undefined);
      try {
        if (!scope || !source) return;
        const query = new URLSearchParams({ ...scope, imageUrl: source, numLayers: String(numLayers) });
        const saved = await read(await budgetFetch(`/api/fal/layerize?${query}`, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        if (saved?.requestId) { setBusy(true); await poll(saved.requestId, controller.signal); }
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Could not load saved layers.');
      } finally {
        if (!controller.signal.aborted) { setChecking(false); setBusy(false); operation.current = null; }
      }
    })();
    return () => { controller.abort(); operation.current?.abort(); };
    // A refreshed signature is the same image; changing versions/counts selects a different saved job.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, source, version.id, numLayers, retry, onPreview]);

  async function generate() {
    if (operation.current || !scope || !source || disabled) return;
    const controller = new AbortController(); operation.current = controller;
    setBusy(true); setError('');
    try {
      const queued = await read(await budgetFetch('/api/fal/layerize', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ ...scope, imageUrl: source, numLayers, editor: true }),
      }));
      if (!queued?.requestId) throw new Error('Could not start Layerize.');
      await poll(queued.requestId, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Layerize failed.');
    } finally {
      if (!controller.signal.aborted) { operation.current = null; setBusy(false); }
    }
  }

  function choose(layer?: EditableLayer) {
    setSelected(layer?.id);
    onPreview(layer ? { versionId: version.id, url: layer.imageUrl, label: layer.name } : undefined);
  }
  async function download(layer?: EditableLayer) {
    setDownloading(true);
    try {
      if (layer) await downloadFromUrl(layer.imageUrl, `${version.label}-${layer.name}.png`);
      else await downloadAllFromUrls(result!.layers!.map(layer => layer.imageUrl), `${version.label}-layers`);
    } catch (error) { setError(error instanceof Error ? error.message : 'Download failed.'); }
    finally { setDownloading(false); }
  }
  const locked = disabled || busy;
  return <>
    <div className={styles.panelHeading}><h2>Layerize</h2><button className={styles.layerizeAction} disabled={locked || checking || !scope || !source || !!result || !!error}
      onClick={() => void generate()}>{busy ? <LoaderCircle size={14} className={styles.spin}/> : <Layers size={14}/>} {result ? 'Saved' : 'Layerize'}</button></div>
    <p className={styles.panelHelp}>Split a version into a clean background and transparent foreground layers with Nano Banana 3.</p>
    <EditorSelect id="layerize-version" label="Image version" value={version.id} disabled={disabled} onChange={onVersion}
      options={versions.map(item => ({ value: item.id, label: item.label, description: item.prompt || undefined }))} />
    <EditorSelect id="layerize-count" label="Number of layers" value={String(numLayers)} disabled={disabled} onChange={value => setNumLayers(Number(value))}
      options={[3,4,5,6].map(count => ({ value: String(count), label: `${count} layers` }))} />
    {busy ? <p className={styles.layerizeStatus} role="status"><LoaderCircle size={17} className={styles.spin}/>Separating layers… You can leave and return while it finishes.</p>
      : checking ? <p className={styles.finePrint} role="status">Checking saved layers…</p>
      : !result && <p className={styles.finePrint}>Only runs when you click Layerize. Your original image and edits stay saved.</p>}
    {error && <div className={styles.errorPanel} role="alert"><p>{error}</p><button onClick={() => setRetry(value => value + 1)}>{requestId ? 'Check status' : 'Try again'}</button></div>}
    {result?.layers && <>
      <div className={styles.layerizeResultsHeading}><span>{result.layers.length} saved layers</span><button disabled={downloading} onClick={() => void download()}><Download size={14}/>Download all</button></div>
      <button className={styles.layerizeOriginal} aria-pressed={!selected} onClick={() => choose()}>View {version.label.toLowerCase()}</button>
      <div className={styles.layerizeList}>{[...result.layers].reverse().map(layer => <div className={styles.layerizeRow} key={layer.id}>
        <button className={styles.layerizeLayer} aria-pressed={selected === layer.id} onClick={() => choose(layer)}>
          <span className={styles.layerizeThumb}><img src={layer.imageUrl} alt=""/></span><span>{layer.name}</span>
        </button><button className={styles.iconButton} aria-label={`Download ${layer.name}`} title={`Download ${layer.name}`} disabled={downloading} onClick={() => void download(layer)}><Download size={15}/></button>
      </div>)}</div>
      <p className={styles.finePrint}>Each PNG is aligned to the full image. Download all for a ZIP containing every layer.</p>
    </>}
  </>;
}
