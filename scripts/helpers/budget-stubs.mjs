// Existing generation suites isolate provider payloads. Budget behavior itself
// is exercised against the real SQL and server helpers in daily-budget.test.mjs.
export function withBudgetStubs(dependencies, globals = {}) {
  return {
    '@/lib/dailyBudgetServer': { assertDailyBudget: async () => {}, budgetErrorResponse: () => null, DailyBudgetError: class extends Error {} },
    '@/lib/budgetedFal': {
      // Match the wrapper boundary: attribution is internal metadata, never a
      // provider input. Real attribution/tagging is covered by fal-usage tests.
      submitBudgetedFal: (_userId, endpoint, { usage: _usage, ...options }) => dependencies['@fal-ai/client'].fal.queue.submit(endpoint, options),
      settleFalBudget: async () => {},
    },
    '@/lib/budgetClient': { budgetFetch: (...args) => (globals.fetch ?? globalThis.fetch)(...args) },
    '@/components/budget/DailyBudgetProvider': { DailyBudgetProvider: () => null, BudgetIndicator: () => null },
    ...dependencies,
  };
}
