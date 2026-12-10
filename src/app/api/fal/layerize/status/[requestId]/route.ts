import { NextRequest, NextResponse } from 'next/server';
import { fal } from '@fal-ai/client';
import sharp from 'sharp';
import { createClient } from '@/lib/supabase/server';
import { signGcsRef } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';
import { describeFalError, isTerminalFalError } from '@/lib/falErrors';
import { failGeneration } from '@/lib/generationFailures';
import { fetchFalQueueResult, getFalBillingColumns, mergeFalBillingParameters, persistFalBillingBestEffort } from '@/lib/falResult';
import { createEditableLayers, LAYERIZE_ENDPOINT, LEGACY_LAYERIZE_ENDPOINT, normalizeFalLayers, type EditableLayer } from '@/lib/layerize';

fal.config({ credentials: process.env.FAL_KEY });
export const maxDuration = 300;

async function signLayers(layers: EditableLayer[], userId: string) {
  return Promise.all(layers.map(async layer => {
    if (layer.imageUrl.startsWith('gcs:') && !layer.imageUrl.startsWith(`gcs:${userId}/`)) throw new Error('This layer does not belong to your account.');
    return { ...layer, imageUrl: await signGcsRef(layer.imageUrl) };
  }));
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ requestId: string }> }) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { requestId } = await params;
    const { data: generation, error } = await supabase.from('generations')
      .select('id, model, status, media_url, parameters, error_message')
      .eq('fal_request_id', requestId).eq('user_id', user.id).in('model', [LAYERIZE_ENDPOINT, LEGACY_LAYERIZE_ENDPOINT]).maybeSingle();
    if (error) throw new Error(error.message);
    if (!generation) return NextResponse.json({ error: 'Layerize request not found.' }, { status: 404 });
    if (generation.status === 'failed') {
      return NextResponse.json({ status: 'failed', error: generation.error_message });
    }
    if (generation.status === 'completed') {
      return NextResponse.json({
        status: 'completed',
        layers: await signLayers(generation.parameters.layers, user.id),
        imageUrl: await signGcsRef(generation.media_url),
      });
    }
    const endpoint = generation.model;
    const status = await fal.queue.status(endpoint, { requestId, logs: false });
    if (['FAILED', 'ERROR', 'CANCELLED', 'CANCELED'].includes(status.status)) return failGeneration(supabase, user.id, requestId, 'Layerize failed. Please try again.');
    if (status.status !== 'COMPLETED') return NextResponse.json({ status: 'pending' });

    let result;
    try {
      result = await fetchFalQueueResult<{ layers: unknown }>(status.response_url, requestId);
    } catch (error) {
      if (!isTerminalFalError(error)) throw error;
      return failGeneration(supabase, user.id, requestId, describeFalError(error));
    }
    let rawLayers;
    try { rawLayers = normalizeFalLayers(result.data.layers, endpoint); }
    catch (error) { return failGeneration(supabase, user.id, requestId, (error as Error).message); }
    // Fetch all temporary outputs first, before their FAL storage window expires.
    const buffers = await Promise.all(rawLayers.map(async layer => {
      const response = await fetch(layer.image.url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`Could not download layer (${response.status}).`);
      return Buffer.from(await response.arrayBuffer());
    }));
    const metadata = await sharp(buffers[0]).metadata();
    const width = metadata.width!;
    const height = metadata.height!;
    const layers = createEditableLayers(rawLayers, width, height);
    const storedLayers = await Promise.all(layers.map(async (layer, index) => ({
      ...layer,
      imageUrl: await uploadMediaToGCS(buffers[index], `${user.id}/${generation.id}/layer-${index}.png`, 'image/png'),
    })));
    const overlays = await Promise.all(layers.map(async (layer, index) => {
      const layerWidth = Math.max(1, Math.round(layer.bounds.width));
      const layerHeight = Math.max(1, Math.round(layer.bounds.height));
      const x = Math.round(layer.bounds.x);
      const y = Math.round(layer.bounds.y);
      const left = Math.max(0, x);
      const top = Math.max(0, y);
      const clippedWidth = Math.min(width, x + layerWidth) - left;
      const clippedHeight = Math.min(height, y + layerHeight) - top;
      if (clippedWidth <= 0 || clippedHeight <= 0) return null;
      return {
        input: await sharp(buffers[index]).resize(layerWidth, layerHeight, { fit: 'fill' })
          .extract({ left: left - x, top: top - y, width: clippedWidth, height: clippedHeight }).png().toBuffer(),
        left,
        top,
      };
    }));
    const composition = await sharp({ create: { width, height, channels: 4, background: '#00000000' } })
      .composite(overlays.filter(overlay => overlay !== null)).png().toBuffer();
    const imageRef = await uploadMediaToGCS(composition, `${user.id}/${generation.id}.png`, 'image/png');
    const billing = await getFalBillingColumns(endpoint, result.billableUnits);
    const { error: saveError } = await supabase.from('generations').update({
      status: 'completed',
      media_url: imageRef,
      parameters: mergeFalBillingParameters({ ...generation.parameters, layers: storedLayers }, billing),
    }).eq('id', generation.id).eq('user_id', user.id);
    if (saveError) throw new Error(`Could not save layers: ${saveError.message}`);
    await persistFalBillingBestEffort(billing, columns => supabase.from('generations').update(columns)
      .eq('id', generation.id).eq('user_id', user.id), `Layerize ${generation.id}`);
    return NextResponse.json({ status: 'completed', layers: await signLayers(storedLayers, user.id), imageUrl: await signGcsRef(imageRef) });
  } catch (error) {
    return NextResponse.json({ error: describeFalError(error) }, { status: 500 });
  }
}
