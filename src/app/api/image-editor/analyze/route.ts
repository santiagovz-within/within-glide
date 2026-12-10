import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { requireEditorScope } from '@/lib/mediaImageEditorServer';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { FlowClientError } from '@/lib/flowClients';
import { requireEditorImages } from '@/lib/imageEditorServer';
import { getImageEditorAnalysis } from '@/lib/imageEditorAnalysisService';

export async function POST(request: NextRequest) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { assetId, sourceId: requestedSourceId, nodeId: requestedNodeId, imageUrl, versionId, refresh, cacheOnly } = await request.json();
    if (refresh !== undefined && typeof refresh !== 'boolean') throw new FlowClientError('Invalid analysis refresh request.');
    if (cacheOnly !== undefined && typeof cacheOnly !== 'boolean') throw new FlowClientError('Invalid saved analysis request.');
    if (cacheOnly && refresh) throw new FlowClientError('A saved analysis lookup cannot request a new scan.');
    const scope = await requireEditorScope(db, user.id, { assetId, sourceId: requestedSourceId, nodeId: requestedNodeId });
    const { sourceId, nodeId, sourceType } = scope;
    const [source] = await requireEditorImages(db, user.id, sourceId, nodeId, [imageUrl], scope);
    // Browsing saved selections never starts a model and remains available at the budget limit.
    if (!cacheOnly) await assertDailyBudget(user.id);
    const result = await getImageEditorAnalysis(db, { userId: user.id, sourceId, nodeId, ...(sourceType === 'chat' ? { sourceType } : {}), imageRef: source.ref }, source.url, { versionId, refresh, cacheOnly });
    return NextResponse.json(result);
  } catch (error) {
    { const response = budgetErrorResponse(error); if (response) return response; }
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('[image-editor/analyze] Provider or image request failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
      status: typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
        ? error.status : undefined,
    });
    return NextResponse.json({ error: 'Could not analyze this image. Please try again.' }, { status: 500 });
  }
}
