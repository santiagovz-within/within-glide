'use client';
import { create } from 'zustand';
import type { DailyBudget } from '@/lib/dailyBudget';
export type BudgetView = 'warning' | 'cap' | 'request' | 'pending' | 'approved' | 'denied' | null;
interface State {
  budget: DailyBudget | null;
  view: BudgetView;
  setBudget: (budget: DailyBudget) => void;
  open: (view: BudgetView) => void;
}
export const useDailyBudgetStore = create<State>((set) => ({ budget: null, view: null,
  setBudget: budget => set({ budget }), open: view => set({ view }),
}));
