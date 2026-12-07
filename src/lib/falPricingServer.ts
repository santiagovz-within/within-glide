import 'server-only';

import type { FalEndpointPrice } from '@/lib/falPricing';

const FAL_PRICING_URL = 'https://api.fal.ai/v1/models/pricing';
const PRICE_REVALIDATE_SECONDS = 15 * 60;
const prices = new Map<string, { price: FalEndpointPrice | undefined; expiresAt: number }>();
const pending = new Map<string, Promise<FalEndpointPrice | undefined>>();
let retryAt = 0;

export class FalPricingUnavailable extends Error {
  constructor(public readonly retryAfterSeconds: number, message = 'Fal pricing is temporarily unavailable') {
    super(message);
  }
}

function retryAfter(value: string | null): number {
  if (!value) return 60;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(delay) ? Math.max(1, Math.ceil(delay)) : 60;
}

async function fetchPrice(endpoint: string, falKey: string): Promise<FalEndpointPrice | undefined> {
  if (Date.now() < retryAt) throw new FalPricingUnavailable(Math.ceil((retryAt - Date.now()) / 1000));
  const url = new URL(FAL_PRICING_URL);
  url.searchParams.set('endpoint_id', endpoint);
  const response = await fetch(url, {
    headers: { Authorization: `Key ${falKey}` },
    next: { revalidate: PRICE_REVALIDATE_SECONDS },
    signal: AbortSignal.timeout(10_000),
  });

  // A missing price belongs to this model only. Cache that absence to avoid
  // repeatedly requesting a removed endpoint from every open canvas.
  if (response.status === 404) return undefined;
  if (!response.ok) {
    const delay = retryAfter(response.headers.get('Retry-After'));
    retryAt = Math.max(retryAt, Date.now() + delay * 1000);
    throw new FalPricingUnavailable(delay, `Fal pricing request failed with status ${response.status}`);
  }

  const payload = await response.json() as { prices?: unknown };
  if (!Array.isArray(payload.prices)) throw new Error('Invalid Fal pricing response');
  const price = payload.prices.find(value => value?.endpoint_id === endpoint);
  if (!price || typeof price.unit_price !== 'number' || !Number.isFinite(price.unit_price)
    || price.unit_price < 0 || typeof price.unit !== 'string' || typeof price.currency !== 'string') {
    throw new Error(`Fal returned no valid price for ${endpoint}`);
  }
  return { endpointId: endpoint, unitPrice: price.unit_price, unit: price.unit, currency: price.currency };
}

/** Price only the model used by this generation; unrelated catalog entries cannot block billing. */
export async function getFalEndpointPrice(endpoint: string): Promise<FalEndpointPrice | undefined> {
  const falKey = process.env.FAL_KEY;
  if (!falKey) throw new Error('FAL_KEY is not configured');
  const cached = prices.get(endpoint);
  if (cached && cached.expiresAt > Date.now()) return cached.price;
  const existing = pending.get(endpoint);
  if (existing) return existing;

  const request = fetchPrice(endpoint, falKey).then(price => {
    prices.set(endpoint, { price, expiresAt: Date.now() + PRICE_REVALIDATE_SECONDS * 1000 });
    return price;
  }).catch(error => {
    // Network/malformed-response failures also need a cooldown. Never invent a zero price.
    if (!(error instanceof FalPricingUnavailable)) retryAt = Math.max(retryAt, Date.now() + 5_000);
    throw error;
  }).finally(() => pending.delete(endpoint));
  pending.set(endpoint, request);
  return request;
}
