'use client';

import { useEffect, type RefObject } from 'react';

/** Move only the image's subtle Y-axis perspective, without rerendering the editor. */
export function useEditorImageTilt(
  containerRef: RefObject<HTMLElement | null>,
  imageRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  useEffect(() => {
    const container = containerRef.current;
    const image = imageRef.current;
    if (!container || !image || !enabled) return;

    const motion = window.matchMedia('(min-width: 721px) and (hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
    let frame: number | undefined;
    let clientX = 0;
    let listening = false;
    const cancelFrame = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    };
    const reset = () => {
      cancelFrame();
      image.style.setProperty('--pointer-yaw', '0deg');
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') { reset(); return; }
      clientX = event.clientX;
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const bounds = container.getBoundingClientRect();
        const progress = bounds.width > 0 ? Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width)) : .5;
        image.style.setProperty('--pointer-yaw', `${(progress * 6 - 3).toFixed(3)}deg`);
      });
    };
    const stop = () => {
      container.removeEventListener('pointermove', move);
      container.removeEventListener('pointerenter', move);
      container.removeEventListener('pointerleave', reset);
      window.removeEventListener('blur', reset);
      listening = false;
      cancelFrame();
      image.style.removeProperty('--pointer-yaw');
    };
    const syncMotion = () => {
      if (!motion.matches) { stop(); return; }
      if (listening) return;
      listening = true;
      container.addEventListener('pointermove', move, { passive: true });
      container.addEventListener('pointerenter', move, { passive: true });
      container.addEventListener('pointerleave', reset);
      window.addEventListener('blur', reset);
    };
    motion.addEventListener('change', syncMotion);
    syncMotion();
    return () => { motion.removeEventListener('change', syncMotion); stop(); };
  }, [containerRef, imageRef, enabled]);
}
