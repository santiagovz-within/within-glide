'use client';

import { useEffect, useState } from 'react';

/** Decode offscreen, fade the image in, then permit analysis/painting. */
export function useEditorImageReady(versionId: string, url: string) {
  const [loaded, setLoaded] = useState<{ key: string; width: number; height: number }>();
  const [revealed, setRevealed] = useState('');
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const key = `${versionId}:${url}`;
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const image = new window.Image();
    image.onload = async () => {
      try {
        await image.decode();
        if (cancelled) return;
        if (!image.naturalWidth || !image.naturalHeight) throw new Error('Empty image');
        setLoaded({ key, width: image.naturalWidth, height: image.naturalHeight });
        timer = setTimeout(() => { if (!cancelled) setRevealed(key); }, 320);
      } catch { if (!cancelled) setFailure({ key, message: 'Could not load this image. Close the editor and try again.' }); }
    };
    image.onerror = () => { if (!cancelled) setFailure({ key, message: 'Could not load this image. Close the editor and try again.' }); };
    image.src = url;
    return () => { cancelled = true; clearTimeout(timer); image.onload = null; image.onerror = null; };
  }, [url, key]);
  return { visible: loaded?.key === key, ready: loaded?.key === key && revealed === key,
    size: loaded?.key === key ? { width: loaded.width, height: loaded.height } : undefined,
    error: failure?.key === key ? failure.message : undefined };
}
