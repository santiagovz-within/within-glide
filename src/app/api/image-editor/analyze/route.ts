import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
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
    await assertDailyBudget(user.id);
    const { sourceId, nodeId, imageUrl, versionId, refresh } = await request.json();
    if (refresh !== undefined && typeof refresh !== 'boolean') throw new FlowClientError('Invalid analysis refresh request.');
    const [source] = await requireEditorImages(db, user.id, sourceId, nodeId, [imageUrl]);
    const result = await getImageEditorAnalysis(db, { userId: user.id, sourceId, nodeId, imageRef: source.ref }, source.url, { versionId, refresh });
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
