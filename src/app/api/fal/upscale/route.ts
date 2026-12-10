import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError } from '@/lib/flowClients';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { FAL_MODELS, getUpscaleVariantConfig, resolveUpscaleVariant } from '@/lib/api/models';
import { getSignedReadUrl } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { describeFalError } from '@/lib/falErrors';
import {
  getFalBillingColumns,
  mergeFalBillingParameters,
  persistFalBillingBestEffort,
  subscribeToFalWithBilling,
} from '@/lib/falResult';

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    await assertDailyBudget(user.id);

    const { model, imageUrl, scaleFactor = 2, modelVariant, sourceType, sourceId, nodeId } = await request.json();

    const modelConfig = FAL_MODELS[model as keyof typeof FAL_MODELS];
    if (!modelConfig || modelConfig.type !== 'upscale') {
      return NextResponse.json({ error: 'Invalid upscale model' }, { status: 400 });
    }

    const variant = resolveUpscaleVariant(model, typeof modelVariant === 'string' ? modelVariant : undefined);
    if (variant === null) {
      return NextResponse.json({ error: 'Invalid upscale model variant' }, { status: 400 });
    }

    const scaleParam = 'scaleParam' in modelConfig ? modelConfig.scaleParam : 'scale';
    const falInput: Record<string, unknown> = { image_url: imageUrl, [scaleParam]: scaleFactor };
    if (variant) falInput[getUpscaleVariantConfig(model)!.param] = variant;
    const falHeaders = await getFalStorageHeaders({
      userId: user.id,
      sourceType: sourceType ?? 'canvas',
      sourceId,
    });

    console.log('[fal/upscale] endpoint:', modelConfig.endpoint, '| scaleParam:', scaleParam, '| scale:', scaleFactor);

    const result = await subscribeToFalWithBilling<Record<string, unknown>>(modelConfig.endpoint, {
      input: falInput,
      headers: falHeaders, usage: { sourceType: sourceType ?? 'canvas', sourceId, nodeId, operation: 'image-upscale' },
    }, user.id);

    const d = result.data;
    const outputUrl =
      (d.image as { url: string } | undefined)?.url ??
      ((d.images as Array<{ url: string }> | undefined)?.[0])?.url ??
      (d.output as { url: string } | undefined)?.url ??
      (d.output_image as { url: string } | undefined)?.url ??
      (d.upscaled_image as { url: string } | undefined)?.url;

    console.log('[fal/upscale] response keys:', Object.keys(d));

    if (!outputUrl) {
      console.error('[fal/upscale] no URL found in response:', JSON.stringify(d));
      return NextResponse.json({ error: 'Upscale returned no image' }, { status: 500 });
    }

    const imageRes = await fetch(outputUrl);
    const imageBuffer = await imageRes.arrayBuffer();
    const contentType = imageRes.headers.get('content-type') ?? 'image/webp';
    const ext = contentType.split('/')[1] ?? 'webp';

    const genId = crypto.randomUUID();
    const objectPath = `${user.id}/${genId}.${ext}`;
    const gcsRef = await uploadMediaToGCS(imageBuffer, objectPath, contentType);
    const signedUrl = await getSignedReadUrl(objectPath);
    const billing = await getFalBillingColumns(modelConfig.endpoint, result.billableUnits);

    const { error: insertError } = await supabase.from('generations').insert({
      id: genId,
      user_id: user.id,
      source_type: sourceType ?? 'canvas',
      source_id: sourceId,
      node_id: nodeId,
      model,
      parameters: mergeFalBillingParameters(
        { scaleFactor, endpoint: modelConfig.endpoint, ...(variant ? { modelVariant: variant } : {}) },
        billing,
      ),
      media_type: 'image',
      media_url: gcsRef,
      status: 'completed',
      fal_request_id: result.requestId,
    });

    if (insertError) {
      throw new Error(`Could not save completed upscale: ${insertError.message}`);
    }

    await persistFalBillingBestEffort(
      billing,
      columns => supabase
        .from('generations')
        .update(columns)
        .eq('id', genId)
        .eq('user_id', user.id),
      `upscale ${genId}`,
    );

    return NextResponse.json({ mediaUrls: [signedUrl], status: 'completed' });
  } catch (err) {
    { const response = budgetErrorResponse(err); if (response) return response; }
    if (err instanceof FlowClientError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error('Upscale error:', err);
    return NextResponse.json({ error: 'Upscale failed', details: describeFalError(err) }, { status: 500 });
  }
}
