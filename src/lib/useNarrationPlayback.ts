'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { selectedTake, type NarrationScript } from './narration';
import { resolveMediaUrl } from './utils/mediaUtils';

export function useNarrationPlayback(script: NarrationScript) {
  const player = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string>();
  const [all, setAll] = useState(false);
  const [error, setError] = useState('');
  const stop = useCallback(() => {
    if (player.current) {
      player.current.onended = null;
      player.current.onerror = null;
      player.current.pause();
      player.current = null;
    }
    setPlaying(undefined);
    setAll(false);
  }, []);
  const playlist = script.paragraphs.map(p => p.selectedId).join(',');
  useEffect(() => stop, [stop, playlist, script.track?.id]);

  function play(id?: string) {
    const toggleOff = id ? playing === id && !all : all;
    stop();
    setError('');
    if (toggleOff) return;
    const clips = !id && script.track ? [script.track] : script.paragraphs.flatMap(row => {
      const take = selectedTake(row);
      return take && (!id || take.id === id) ? [take] : [];
    });
    if (!clips.length) return;
    const audio = new Audio();
    player.current = audio;
    setAll(!id);
    const failed = () => {
      if (player.current !== audio) return;
      stop();
      setError('Could not play this recording. Try again or download the track.');
    };
    const start = async (index: number) => {
      const clip = clips[index];
      setPlaying(clip.id);
      try {
        const url = await resolveMediaUrl(clip.url);
        if (player.current !== audio) return;
        audio.onerror = failed;
        audio.onended = () => index + 1 < clips.length ? void start(index + 1) : stop();
        audio.src = url;
        await audio.play();
      } catch { failed(); }
    };
    void start(0);
  }
  return { play, stop, playing, all, error };
}
