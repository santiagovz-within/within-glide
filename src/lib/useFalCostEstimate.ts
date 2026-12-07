'use client';

import { useEffect } from 'react';
import { estimateFalCost, formatFalCostEstimate, type FalCostEstimateInput } from '@/lib/falPricing';
import { getFalPricingRule } from '@/lib/api/models';
import { getReferenceVideoEstimatePrice } from '@/lib/api/referenceVideo';
import { useFalPricingStore } from '@/lib/stores/falPricingStore';

/** Estimated USD cost of the given Fal job(s), or null while unknown. */
export function useFalCostEstimateValue(
  input: FalCostEstimateInput | FalCostEstimateInput[] | null,
): number | null {
  const prices = useFalPricingStore(state => state.prices);
  const load = useFalPricingStore(state => state.load);
  const endpointKey = JSON.stringify([...new Set((input ? (Array.isArray(input) ? input : [input]) : [])
    .map(job => job.endpoint))].sort());

  useEffect(() => {
    const endpoints = JSON.parse(endpointKey) as string[];
    if (!endpoints.length) return;
    void load(endpoints);
    const timer = setInterval(() => { void load(endpoints); }, 60_000);
    return () => clearInterval(timer);
  }, [load, endpointKey]);

  if (!input) return null;
  const jobs = Array.isArray(input) ? input : [input];
  if (jobs.length === 0) return null;

  let total = 0;
  for (const job of jobs) {
    const estimate = estimateFalCost(
      getReferenceVideoEstimatePrice(job.endpoint, prices[job.endpoint]),
      getFalPricingRule(job.endpoint),
      job,
    );
    if (estimate === null) return null;
    total += estimate;
  }

  return total;
}

export function useFalCostEstimate(
  input: FalCostEstimateInput | FalCostEstimateInput[] | null,
): string | null {
  return formatFalCostEstimate(useFalCostEstimateValue(input));
}
