// Existing generation suites isolate provider payloads. Budget behavior itself
// is exercised against the real SQL and server helpers in daily-budget.test.mjs.
export function withBudgetStubs(dependencies, globals = {}) {
  return {
    '@/lib/dailyBudgetServer': { assertDailyBudget: async () => {}, budgetErrorResponse: () => null, DailyBudgetError: class extends Error {} },
    '@/lib/budgetedFal': {
      submitBudgetedFal: (_userId, ...args) => dependencies['@fal-ai/client'].fal.queue.submit(...args),
      settleFalBudget: async () => {},
    },
    '@/lib/budgetClient': { budgetFetch: (...args) => (globals.fetch ?? globalThis.fetch)(...args) },
    '@/components/budget/DailyBudgetProvider': { DailyBudgetProvider: () => null, BudgetIndicator: () => null },
    ...dependencies,
  };
}
