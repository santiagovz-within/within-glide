import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

function dailyBudget(overrides = {}) {
  const budget = {
    day: '2026-12-16', resetsAt: '2026-12-17T06:00:00+00:00',
    spentUsd: 100, reservedUsd: 0, limitUsd: 200,
    warningAcknowledged: false, request: null,
    ...overrides,
  };
  return {
    ...budget,
    remainingUsd: Math.max(0, budget.limitUsd - budget.spentUsd - budget.reservedUsd),
    capped: budget.spentUsd >= budget.limitUsd,
  };
}

function loadBudget(getDailyBudget = async () => dailyBudget()) {
  return loadTypeScript('src/lib/mcp/budget.ts', {
    'server-only': {},
    '@/lib/dailyBudgetServer': { getDailyBudget },
  });
}

test('the warning starts at $100 settled spend, not reserved funds', () => {
  const { mcpBudgetStatus } = loadBudget();
  for (const spentUsd of [0, 99, 99.99]) {
    const result = mcpBudgetStatus('alice', dailyBudget({ spentUsd, reservedUsd: 100 }));
    assert.equal(result.warning, null, `No warning for $${spentUsd} settled spend`);
    assert.equal(result.reserved_usd, 100);
  }
  for (const spentUsd of [100, 100.01, 175]) {
    const result = mcpBudgetStatus('alice', dailyBudget({ spentUsd }));
    assert.equal(result.warning.code, 'daily_budget_warning');
    assert.equal(result.warning_threshold_usd, 100);
    assert.match(result.warning.message, /\$100\.00/);
    assert.match(result.warning.instruction, /does not stop requested work/);
    assert.match(result.warning.instruction, /Continue checking jobs that have already started/);
  }
});

test('warning identity is stable across polls and changes with the account or budget day', () => {
  const { mcpBudgetStatus } = loadBudget();
  const first = mcpBudgetStatus('alice-private-id', dailyBudget()).warning.id;
  const polled = mcpBudgetStatus('alice-private-id', dailyBudget({ spentUsd: 125, reservedUsd: 25 })).warning.id;
  const nextDay = mcpBudgetStatus('alice-private-id', dailyBudget({ day: '2026-12-17', resetsAt: '2026-12-18T06:00:00+00:00' })).warning.id;
  const otherAccount = mcpBudgetStatus('bob-private-id', dailyBudget()).warning.id;
  assert.equal(first, polled);
  assert.notEqual(first, nextDay);
  assert.notEqual(first, otherAccount);
  assert.doesNotMatch(first, /alice-private-id/);
});

test('reported limits include approved extensions and availability excludes ongoing reservations', () => {
  const { mcpBudgetStatus } = loadBudget();
  const result = mcpBudgetStatus('alice', dailyBudget({ spentUsd: 220, reservedUsd: 35, limitUsd: 300 }));
  assert.equal(result.currency, 'USD');
  assert.equal(result.spent_usd, 220);
  assert.equal(result.reserved_usd, 35);
  assert.equal(result.limit_usd, 300);
  assert.equal(result.remaining_usd, 45);
  assert.equal(result.capped, false);
  assert.equal(result.time_zone, 'America/Mexico_City');
  assert.equal(result.resets_at, '2026-12-17T06:00:00+00:00');
  assert.match(result.warning.message, /daily limit is \$300\.00/);
  assert.match(result.warning.message, /\$45\.00 remaining after \$35\.00 reserved/);
  const capped = mcpBudgetStatus('alice', dailyBudget({ spentUsd: 300, limitUsd: 300 }));
  assert.equal(capped.capped, true);
  assert.equal(capped.remaining_usd, 0);
});

test('browser acknowledgment neither suppresses the Claude warning nor leaks private request details', () => {
  const { mcpBudgetStatus } = loadBudget();
  const plain = dailyBudget();
  const acknowledged = dailyBudget({ warningAcknowledged: true, request: {
    id: 'private-request-id', user_id: 'alice-private-id', email: 'private-email@within.co',
    reason: 'Private client budget justification', display_name: 'Private Person',
    status: 'approved', additional_usd: 100,
  } });
  const snapshot = structuredClone(acknowledged);
  const result = mcpBudgetStatus('alice', acknowledged);
  assert.deepEqual(result, mcpBudgetStatus('alice', plain));
  assert.deepEqual(acknowledged, snapshot, 'Reporting must not mutate shared acknowledgment state');
  assert.equal('request' in result, false);
  assert.equal('warningAcknowledged' in result, false);
  assert.doesNotMatch(JSON.stringify(result), /private-request|private-email|Private client|Private Person|alice-private-id/);
});

test('budget reads use the connected account and recheck settled spend on every response', async () => {
  const seen = [];
  let spentUsd = 99.99;
  const { readMcpBudget } = loadBudget(async userId => {
    seen.push(userId);
    return dailyBudget({ spentUsd });
  });
  assert.equal((await readMcpBudget('alice')).warning, null);
  spentUsd = 100.25;
  const completed = await readMcpBudget('alice');
  assert.equal(completed.spent_usd, 100.25);
  assert.equal(completed.warning.code, 'daily_budget_warning');
  assert.deepEqual(seen, ['alice', 'alice']);
});

test('concurrent budget reads keep different users separate', async () => {
  const { readMcpBudget } = loadBudget(async userId => dailyBudget({ spentUsd: userId === 'alice' ? 125 : 75 }));
  const [alice, bob] = await Promise.all([readMcpBudget('alice'), readMcpBudget('bob')]);
  assert.equal(alice.spent_usd, 125);
  assert.equal(alice.warning.code, 'daily_budget_warning');
  assert.equal(bob.spent_usd, 75);
  assert.equal(bob.warning, null);
});

test('a reporting outage returns a safe advisory without throwing or exposing internals', async t => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const { readMcpBudget } = loadBudget(async () => { throw new Error('private-database-password'); });
  const result = await readMcpBudget('alice');
  assert.equal(result.status, 'unavailable');
  assert.equal('spent_usd' in result, false);
  assert.equal('warning' in result, false);
  assert.match(result.message, /tool result is still valid/);
  assert.match(result.message, /Do not resubmit an accepted job/);
  assert.match(result.message, /generation budget enforcement still applies/);
  assert.doesNotMatch(JSON.stringify({ result, logged }), /private-database-password/);
});
