import 'server-only';
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

let cachedKeys: { expiresAt: number; keys: KeyObject[] } | undefined;
async function publicKeys(): Promise<KeyObject[]> {
  if (cachedKeys && cachedKeys.expiresAt > Date.now()) return cachedKeys.keys;
  const response = await fetch('https://rest.fal.ai/.well-known/jwks.json', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error('Could not verify the FAL callback.');
  const { keys } = await response.json();
  const valid: KeyObject[] = [];
  for (const key of Array.isArray(keys) ? keys : []) {
    if (typeof key?.x !== 'string' || Buffer.from(key.x, 'base64url').length !== 32) continue;
    try { valid.push(createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.x }, format: 'jwk' })); } catch { /* Ignore malformed keys. */ }
  }
  if (!valid.length) throw new Error('FAL callback verification keys are unavailable.');
  cachedKeys = { keys: valid, expiresAt: Date.now() + 60 * 60 * 1000 };
  return valid;
}

/** https://fal.ai/docs/documentation/model-apis/inference/webhooks */
export async function verifyFalWebhook(headers: Headers, body: Buffer): Promise<boolean> {
  const requestId = headers.get('x-fal-webhook-request-id');
  const userId = headers.get('x-fal-webhook-user-id');
  const timestamp = headers.get('x-fal-webhook-timestamp');
  const signature = headers.get('x-fal-webhook-signature');
  if (!requestId || !userId || !timestamp || !/^\d+$/.test(timestamp) || !signature || !/^[a-f\d]{128}$/i.test(signature)
    || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const message = Buffer.from([requestId, userId, timestamp, createHash('sha256').update(body).digest('hex')].join('\n'));
  const bytes = Buffer.from(signature, 'hex');
  return (await publicKeys()).some(key => verify(null, message, key, bytes));
}
