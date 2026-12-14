import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerCacheLifecycle, providerCacheRule } from './configure-provider-cache-lifecycle.mjs';

test('cleanup rules preserve existing bucket policies and apply only to stale disposable provider inputs', () => {
  const existing = { rule: [{ action: { type: 'SetStorageClass', storageClass: 'COLDLINE' }, condition: { age: 365 } }] };
  const snapshot = structuredClone(existing);
  const merged = providerCacheLifecycle(existing);
  assert.deepEqual(existing, snapshot);
  assert.deepEqual(merged.rule[0], snapshot.rule[0]);
  assert.equal(merged.rule.length, 2);
  assert.equal(merged.rule[1].condition.daysSinceCustomTime, 7);
  for (const original of ['owner/refs/image.webp', 'owner/image-editor/original.png', 'refs/owner/image.png', '_internal/image-editor-masks/v2/mask.json']) {
    assert.equal(providerCacheRule.condition.matchesPrefix.some(prefix => original.startsWith(prefix)), false);
  }
  assert.equal(providerCacheRule.condition.matchesPrefix.some(prefix => '_temporary/provider-inputs/v1/owner/cached.webp'.startsWith(prefix)), true);
});

test('reapplying the lifecycle config is idempotent despite JSON property order', () => {
  const existing = { rule: [{ condition: { matchesPrefix: ['_temporary/provider-inputs/'], daysSinceCustomTime: 7 }, action: { type: 'Delete' } }] };
  assert.equal(providerCacheLifecycle(existing).rule.length, 1);
  assert.equal(providerCacheLifecycle(providerCacheLifecycle()).rule.length, 1);
});
