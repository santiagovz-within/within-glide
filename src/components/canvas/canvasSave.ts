'use client';

import { createContext } from 'react';
import { useFlowStore } from '@/lib/stores/flowStore';

export const CanvasSaveContext = createContext<(() => Promise<void>) | null>(null);

/** Wait for an earlier autosave before taking another canvas snapshot. */
export async function waitForCanvasSave() {
  if (useFlowStore.getState().isSaving) {
    await new Promise<void>((resolve) => {
      let unsubscribe = () => {};
      const timeoutId = window.setTimeout(() => {
        unsubscribe();
        resolve();
      }, 30_000);
      unsubscribe = useFlowStore.subscribe((state) => {
        if (state.isSaving) return;
        window.clearTimeout(timeoutId);
        unsubscribe();
        resolve();
      });
    });
  }
}
