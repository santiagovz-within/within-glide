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
  if (url.includes('/api/higgsfield/')) {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const submitted = method.toUpperCase() === 'POST' && /\/api\/higgsfield\/(generate|characters)(?:\?|$)/.test(url);
    if (submitted || response.headers.get('X-Higgsfield-Usage-Changed') === '1') {
      window.dispatchEvent(new Event('higgsfield:usage-changed'));
    }
  }
  return response;
}
