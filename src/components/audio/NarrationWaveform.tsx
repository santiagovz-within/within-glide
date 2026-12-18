'use client';

import { useEffect, useState } from 'react';
import { needsSpeech, selectedTake, type NarrationTake } from '@/lib/narration';
import type { NarrationController } from '@/lib/useNarration';
import { resolveMediaUrl } from '@/lib/utils/mediaUtils';
import s from './Narration.module.css';

interface Envelope { duration: number; peaks: number[] }
const cache = new Map<string, Envelope>();
// Decode one clip at a time. Cache just its small amplitude envelope, never the PCM.
let work = Promise.resolve();
function enqueue(run: () => Promise<void>) {
  work = work.then(run).catch(() => { /* Playback remains available if the waveform fails. */ });
}
async function measure(take: Pick<NarrationTake, 'id' | 'url'>, signal: AbortSignal) {
  const existing = cache.get(take.id);
  if (existing) return existing;
  const response = await fetch(await resolveMediaUrl(take.url), { signal });
  if (!response.ok || Number(response.headers.get('content-length')) > 8_000_000) return;
  const bytes = await response.arrayBuffer();
  if (signal.aborted || bytes.byteLength > 8_000_000) return;
  const pcm = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(bytes);
  const samples = pcm.getChannelData(0);
  const peaks = Array.from({ length: 96 }, (_, n) => {
    let peak = 0;
    for (let i = Math.floor(n * samples.length / 96); i < (n + 1) * samples.length / 96; i++) {
      peak = Math.max(peak, Math.abs(samples[i]));
    }
    return peak;
  });
  const result = { duration: pcm.duration, peaks };
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  cache.set(take.id, result);
  return result;
}

export function NarrationWaveform({ controller }: { controller: NarrationController }) {
  const { paragraphs, track } = controller.script;
  const [shapes, setShapes] = useState<Record<string, Envelope>>({});
  // Avoid restarting downloads when only the editable text changes.
  const clips = paragraphs.flatMap(row => selectedTake(row) ?? []);
  const sources = JSON.stringify(clips.map(({ id, url }) => ({ id, url })));
  useEffect(() => {
    const abort = new AbortController();
    for (const clip of JSON.parse(sources) as NarrationTake[]) {
      enqueue(async () => {
        if (abort.signal.aborted) return;
        const shape = await measure(clip, abort.signal);
        if (shape && !abort.signal.aborted) setShapes(prev => ({ ...prev, [clip.id]: shape }));
      });
    }
    return () => abort.abort();
  }, [sources]);
  const total = track?.duration ?? clips.reduce((sum, clip) => sum + (shapes[clip.id]?.duration ?? clip.duration ?? 0), 0);
  return <>
    <div className={s.wave} aria-hidden>
      {paragraphs.map(row => {
        const clip = selectedTake(row);
        const shape = clip && shapes[clip.id];
        const active = clip && (controller.playback.playing === clip.id || (track && controller.playback.playing === track.id));
        const max = shape ? Math.max(0.01, ...shape.peaks) : 1;
        return <div key={row.id} className={s.segment} data-active={!!active} data-edited={!!clip && needsSpeech(row)}
          style={{ flexGrow: shape?.duration ?? clip?.duration ?? 1 }}>
          {shape ? <svg viewBox="0 0 288 32" preserveAspectRatio="none">
            {shape.peaks.map((p, i) => {
              const h = Math.max(2, Math.sqrt(p / max) * 29);
              return <rect key={i} x={i * 3} y={(32 - h) / 2} width={2} height={h} rx={1} fill="currentColor" />;
            })}
          </svg> : <span />}
        </div>;
      })}
    </div>
    {total > 0 && <span className={s.duration}>{total.toFixed(1)} s</span>}
  </>;
}
