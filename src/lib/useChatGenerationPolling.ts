'use client';

import { budgetFetch as fetch } from '@/lib/budgetClient';

import { useEffect, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useChatStore } from '@/lib/stores/chatStore';
import { useGalleryStore } from '@/lib/stores/galleryStore';
import type { Generation } from '@/types';

/** Resume queued images, videos and draft completions when their session loads. */
export function useChatGenerationPolling() {
  const generations = useChatStore(state => state.generations);
  // Completing another item reruns this effect. Retain MCP polling deadlines
  // across those renders instead of restarting every request three seconds later.
  const higgsfieldDeadlines = useRef(new Map<string, number>());
  useEffect(() => {
    const controller = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const supabase = createClient();
    const pending = Object.values(generations).filter(generation => (generation.fal_request_id || generation.parameters?.provider === 'higgsfield')
      && ['pending', 'processing'].includes(generation.status));
    const deadlines = higgsfieldDeadlines.current;
    for (const id of deadlines.keys()) {
      if (!['pending', 'processing'].includes(generations[id]?.status)) deadlines.delete(id);
    }
    for (const generation of pending) {
      const higgsfield = generation.parameters?.provider === 'higgsfield';
      const poll = async () => {
        let delay = 3000;
        try {
          const query = new URLSearchParams({ mediaType: generation.media_type });
          if (typeof generation.parameters?.endpoint === 'string') query.set('endpoint', generation.parameters.endpoint);
          const url = higgsfield
            ? `/api/higgsfield/status/${encodeURIComponent(generation.id)}`
            : `/api/fal/status/${generation.fal_request_id}?${query}`;
          const response = await fetch(url, { signal: controller.signal });
          const status = await response.json();
          if (higgsfield) {
            if ([401, 403].includes(response.status)) delay = 30_000;
            else if (Number.isFinite(status.pollAfter) && status.pollAfter > 0) {
              delay = Math.min(2_147_483_647, Math.max(1000, status.pollAfter * 1000));
            }
          }
          if (response.ok && ['completed', 'failed'].includes(status.status)) {
            const { data, error } = await supabase.from('generations').select('*').eq('id', generation.id)
              .abortSignal(controller.signal).single();
            if (data && !error && !controller.signal.aborted && (!higgsfield || ['completed', 'failed'].includes(data.status))) {
              useChatStore.getState().addGeneration(data as Generation);
              useGalleryStore.getState().addGeneration(data as Generation);
              return;
            }
          }
        } catch {
          // Transport errors do not imply the paid request failed; retry while mounted.
        }
        schedule(delay);
      };
      const schedule = (delay: number) => {
        if (controller.signal.aborted) return;
        if (higgsfield) deadlines.set(generation.id, Date.now() + delay);
        const timer = setTimeout(() => {
          timers.delete(timer);
          deadlines.delete(generation.id);
          void poll();
        }, delay);
        timers.add(timer);
      };
      const deadline = deadlines.get(generation.id);
      schedule(deadline ? Math.max(0, deadline - Date.now()) : higgsfield ? 5000 : 3000);
    }
    return () => { controller.abort(); timers.forEach(clearTimeout); };
  }, [generations]);
}
