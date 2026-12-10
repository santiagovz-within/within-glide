'use client';
import { useDailyBudgetStore } from '@/lib/stores/dailyBudgetStore';

/** Only API clients opt in; this does not replace the browser's global fetch. */
export async function budgetFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await globalThis.fetch(input, init);
  if (response.status === 402) {
    const data = await response.clone().json().catch(() => null);
    if (data?.code === 'daily_budget_exceeded' && data.budget) {
      const state = useDailyBudgetStore.getState();
      state.setBudget(data.budget);
      state.open(data.budget.request?.status === 'pending' ? 'pending' : 'cap');
    }
  }
  const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
  if (/\/api\/(fal|google|image-editor|realtime)\//.test(url)) window.dispatchEvent(new Event('glide:budget-refresh'));
  return response;
}
