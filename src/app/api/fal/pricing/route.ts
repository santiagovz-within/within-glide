import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getFalPricingEndpointIds } from '@/lib/api/models';
import { MUSIC_MODELS } from '@/lib/api/music';
import { NARRATION_MODELS } from '@/lib/api/narration';
import { FalPricingUnavailable, getFalEndpointPrice } from '@/lib/falPricingServer';

const allowedEndpoints = new Set([
  ...getFalPricingEndpointIds(),
  ...MUSIC_MODELS.map(model => model.endpoint),
  ...NARRATION_MODELS.map(model => model.endpoint),
]);

export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const endpoint = new URL(request.url).searchParams.get('endpoint_id');
  // Old tabs may still ask for the entire catalog. Do not let those requests
  // consume the pricing quota needed for completed generations.
  if (!endpoint) return NextResponse.json({ prices: {} });
  if (!allowedEndpoints.has(endpoint)) {
    return NextResponse.json({ error: 'Unknown pricing endpoint' }, { status: 400 });
  }

  const falKey = process.env.FAL_KEY;
  if (!falKey) {
    console.error('[fal/pricing] FAL_KEY is not configured');
    return NextResponse.json({ prices: {} }, { status: 503 });
  }

  try {
    const price = await getFalEndpointPrice(endpoint);

    return NextResponse.json(
      { prices: price ? { [endpoint]: price } : {} },
      { headers: { 'Cache-Control': 'private, max-age=300' } },
    );
  } catch (error) {
    console.error('[fal/pricing] Failed to load endpoint pricing:', error);
    return NextResponse.json({ prices: {} }, {
      status: 503,
      headers: { 'Retry-After': String(error instanceof FalPricingUnavailable ? error.retryAfterSeconds : 60) },
    });
  }
}
