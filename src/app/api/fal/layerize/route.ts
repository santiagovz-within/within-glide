import { submitBudgetedFal } from '@/lib/budgetedFal';
import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError } from '@/lib/flowClients';
import { NextRequest, NextResponse } from 'next/server';
import { fal } from '@fal-ai/client';
import { createClient } from '@/lib/supabase/server';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { describeFalError } from '@/lib/falErrors';
import { LAYERIZE_ENDPOINT } from '@/lib/layerize';
import { ownedEditorRef, requireEditorScope } from '@/lib/mediaImageEditorServer';
import { requireEditorImages } from '@/lib/imageEditorServer';
import { signGcsRef } from '@/lib/gcs';
import type { SupabaseClient } from '@supabase/supabase-js';

fal.config({ credentials: process.env.FAL_KEY });

async function editorSource(db: SupabaseClient, userId: string, input: Record<string, unknown>) {
  const scope = await requireEditorScope(db, userId, input);
  const [source] = await requireEditorImages(db, userId, scope.sourceId, scope.nodeId, [input.imageUrl], scope);
  return { scope, source };
}

async function savedRequest(db: SupabaseClient, userId: string, source: string, sourceId: string, nodeId: string, numLayers: number) {
  const { data, error } = await db.from('generations').select('fal_request_id,status')
    .eq('user_id', userId).eq('source_id', sourceId).eq('node_id', nodeId).eq('model', LAYERIZE_ENDPOINT)
    .eq('parameters->>layerizeSourceUrl', source).eq('parameters->>numLayers', String(numLayers))
    .in('status', ['processing', 'completed']).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error('Could not check saved layers. Please try again.');
  return data?.fal_request_id ? { requestId: data.fal_request_id, status: data.status } : null;
}

/** Read saved work without submitting inference. Used when changing editor versions. */
export async function GET(request: NextRequest) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const input = Object.fromEntries(request.nextUrl.searchParams);
    const { scope, source } = await editorSource(db, user.id, input);
    const numLayers = Number(input.numLayers ?? 4);
    if (!Number.isInteger(numLayers) || numLayers < 3 || numLayers > 6) return NextResponse.json({ error: 'Choose 3 to 6 layers.' }, { status: 400 });
    return NextResponse.json(await savedRequest(db, user.id, source.ref, scope.sourceId, scope.nodeId, numLayers));
  } catch (error) {
    return NextResponse.json({ error: describeFalError(error) }, { status: error instanceof FlowClientError ? error.status : 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await request.json();
    const numLayers = body.numLayers ?? 4;
    if (!Number.isInteger(numLayers) || numLayers < 3 || numLayers > 6) return NextResponse.json({ error: 'Choose 3 to 6 layers.' }, { status: 400 });
    let { sourceId, nodeId } = body;
    let sourceType: 'canvas' | 'chat' = 'canvas';
    let sourceRef: string;
    let imageUrl: string;
    if (body.editor === true) {
      const { scope, source } = await editorSource(supabase, user.id, body);
      sourceId = scope.sourceId; nodeId = scope.nodeId; sourceType = scope.sourceType;
      sourceRef = source.ref; imageUrl = source.url;
      const saved = await savedRequest(supabase, user.id, sourceRef, sourceId, nodeId, numLayers);
      if (saved) return NextResponse.json(saved);
    } else {
      sourceRef = ownedEditorRef(body.imageUrl, user.id);
      imageUrl = await signGcsRef(sourceRef);
    }
    await assertDailyBudget(user.id);
    const headers = await getFalStorageHeaders({ userId: user.id, sourceType, sourceId });
    const { request_id } = await submitBudgetedFal(user.id, LAYERIZE_ENDPOINT, {
      input: {
        image_url: imageUrl,
        num_layers: numLayers,
        aspect_ratio: 'auto',
        resolution: '2K',
        thinking_level: 'high',
      },
      headers, usage: { sourceType, sourceId, nodeId, operation: 'layerize' },
    });
    const { error } = await supabase.from('generations').insert({
      user_id: user.id,
      source_type: sourceType,
      source_id: sourceId,
      node_id: nodeId,
      model: LAYERIZE_ENDPOINT,
      parameters: { endpoint: LAYERIZE_ENDPOINT, operation: 'layerize', layerizeSourceUrl: sourceRef, numLayers,
        ...(body.editor === true ? { imageEditorHidden: true, ...(body.assetId ? { imageEditorAssetId: body.assetId } : {}) } : {}) },
      media_type: 'image',
      media_url: '',
      status: 'processing',
      fal_request_id: request_id,
    });
    if (error) throw new Error(`Could not save Layerize request: ${error.message}`);
    return NextResponse.json({ requestId: request_id, status: 'pending' });
  } catch (error) {
    { const response = budgetErrorResponse(error); if (response) return response; }
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: describeFalError(error) }, { status: 500 });
  }
}
