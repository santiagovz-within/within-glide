'use client';

import { budgetFetch as fetch } from '@/lib/budgetClient';

import { create } from 'zustand';
import type { FalEndpointPrice } from '@/lib/falPricing';

interface FalPricingStore {
  prices: Record<string, FalEndpointPrice>;
  load: (endpoints: string[]) => Promise<void>;
}

const pending = new Set<string>();
const refreshAt = new Map<string, number>();

export const useFalPricingStore = create<FalPricingStore>((set) => ({
  prices: {},
  load: async (endpoints) => {
    for (const endpoint of new Set(endpoints)) {
      if (pending.has(endpoint) || (refreshAt.get(endpoint) ?? 0) > Date.now()) continue;
      pending.add(endpoint);
      let delay = 60_000;
      try {
        const response = await fetch(`/api/fal/pricing?endpoint_id=${encodeURIComponent(endpoint)}`);
        if (!response.ok) {
          const retry = Number(response.headers.get('Retry-After'));
          if (Number.isFinite(retry) && retry > 0) delay = Math.max(delay, retry * 1000);
          throw new Error('Pricing unavailable');
        }
        const payload = await response.json() as { prices?: Record<string, FalEndpointPrice> };
        set(state => {
          const prices = { ...state.prices };
          delete prices[endpoint];
          if (payload.prices?.[endpoint]) prices[endpoint] = payload.prices[endpoint];
          return { prices };
        });
        delay = 15 * 60_000;
      } catch {
        // Retain other models' prices, but don't display an expired price for this one.
        set(state => {
          const prices = { ...state.prices };
          delete prices[endpoint];
          return { prices };
        });
      } finally {
        refreshAt.set(endpoint, Date.now() + delay);
        pending.delete(endpoint);
      }
    }
  },
}));
