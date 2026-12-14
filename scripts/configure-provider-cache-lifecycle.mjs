import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const providerCacheRule = {
  action: { type: 'Delete' },
  condition: { daysSinceCustomTime: 7, matchesPrefix: ['_temporary/provider-inputs/'] },
};
const normalized = value => Array.isArray(value) ? value.map(normalized)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalized(value[key])])) : value;
const sameRule = rule => JSON.stringify(normalized(rule)) === JSON.stringify(normalized(providerCacheRule));

/** Merge, never replace unrelated storage policies. Originals do not live under
 * this reserved temporary prefix. Custom time is refreshed on every cache use. */
export function providerCacheLifecycle(current = {}) {
  const rules = current.rule ?? [];
  return { ...current, rule: rules.some(sameRule) ? [...rules] : [...rules, providerCacheRule] };
}

async function main() {
  const args = process.argv.slice(2);
  const bucket = args.find(arg => !arg.startsWith('--')) ?? process.env.GCS_BUCKET_NAME ?? 'within-glide';
  if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket) || args.some(arg => arg.startsWith('--') && arg !== '--apply')) {
    throw new Error('Usage: node scripts/configure-provider-cache-lifecycle.mjs [bucket] [--apply]');
  }
  // Reuse the operator's gcloud session; never persist or print its access token.
  const token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const read = await fetch(`${url}?fields=metageneration,lifecycle`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!read.ok) throw new Error(`Could not read bucket lifecycle (${read.status}).`);
  const metadata = await read.json();
  const lifecycle = providerCacheLifecycle(metadata.lifecycle);
  const changed = lifecycle.rule.length !== (metadata.lifecycle?.rule?.length ?? 0);
  if (args.includes('--apply') && changed) {
    const response = await fetch(`${url}?ifMetagenerationMatch=${encodeURIComponent(metadata.metageneration)}`, {
      method: 'PATCH', headers, body: JSON.stringify({ lifecycle }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Could not apply cache lifecycle (${response.status}); existing rules were not overwritten.`);
    const result = await response.json();
    if (!result.lifecycle?.rule?.some(sameRule)) throw new Error('The cache lifecycle rule was not returned by storage.');
  }
  console.log(JSON.stringify({ bucket, mode: args.includes('--apply') ? 'applied' : 'dry-run', changed,
    previousRuleCount: metadata.lifecycle?.rule?.length ?? 0, ruleCount: lifecycle.rule.length, cacheRule: providerCacheRule }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
