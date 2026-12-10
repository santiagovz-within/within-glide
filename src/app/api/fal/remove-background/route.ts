import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError } from '@/lib/flowClients';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getSignedReadUrl } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { describeFalError } from '@/lib/falErrors';
import { FAL_MODELS } from '@/lib/api/models';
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

    const { imageUrl, sourceType = 'canvas', sourceId, nodeId } = await request.json();
    if (!imageUrl) return NextResponse.json({ error: 'imageUrl is required' }, { status: 400 });
    const falHeaders = await getFalStorageHeaders({
      userId: user.id,
      sourceType,
      sourceId,
    });

    const endpoint = FAL_MODELS['ideogram-remove-bg'].endpoint;
    const result = await subscribeToFalWithBilling<{ image?: { url: string } }>(
      endpoint,
      {
        input: { image_url: imageUrl },
        headers: falHeaders, usage: { sourceType, sourceId, nodeId, operation: 'remove-background' },
      }, user.id);

    const falResult = result.data;
    const outputUrl = falResult.image?.url;
    if (!outputUrl) return NextResponse.json({ error: 'No output image returned' }, { status: 500 });

    const imageRes = await fetch(outputUrl);
    if (!imageRes.ok) throw new Error(`Could not download the background-removed image (${imageRes.status}).`);
    const imageBuffer = await imageRes.arrayBuffer();
    const contentType = imageRes.headers.get('content-type') ?? 'image/png';
    const ext = contentType.split('/')[1] ?? 'png';

    const genId = crypto.randomUUID();
    const objectPath = `${user.id}/${genId}.${ext}`;
    const gcsRef = await uploadMediaToGCS(imageBuffer, objectPath, contentType);
    const signedUrl = await getSignedReadUrl(objectPath);
    const billing = await getFalBillingColumns(endpoint, result.billableUnits);

    const { error: insertError } = await supabase.from('generations').insert({
      id: genId,
      user_id: user.id,
      source_type: sourceType,
      source_id: sourceId,
      node_id: nodeId,
      model: 'ideogram-remove-bg',
      parameters: mergeFalBillingParameters({ endpoint }, billing),
      media_type: 'image',
      media_url: gcsRef,
      status: 'completed',
      fal_request_id: result.requestId,
    });

    if (insertError) {
      throw new Error(`Could not save completed background removal: ${insertError.message}`);
    }

    await persistFalBillingBestEffort(
      billing,
      columns => supabase
        .from('generations')
        .update(columns)
        .eq('id', genId)
        .eq('user_id', user.id),
      `background removal ${genId}`,
    );

    return NextResponse.json({ mediaUrls: [signedUrl], status: 'completed' });
  } catch (err) {
    { const response = budgetErrorResponse(err); if (response) return response; }
    if (err instanceof FlowClientError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error('Remove background error:', describeFalError(err));
    return NextResponse.json(
      { error: 'Remove background failed', details: describeFalError(err) },
      { status: 500 },
    );
  }
}
