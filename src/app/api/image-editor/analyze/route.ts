import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI } from '@google/genai';
import sharp from 'sharp';
import { createClient } from '@/lib/supabase/server';
import { FlowClientError } from '@/lib/flowClients';
import { loadEditorImage, requireEditorImages } from '@/lib/imageEditorServer';
import { analyzeEditorImage } from '@/lib/imageEditorAnalysis';

export async function POST(request: NextRequest) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { sourceId, nodeId, imageUrl } = await request.json();
    const [source] = await requireEditorImages(db, user.id, sourceId, nodeId, [imageUrl]);
    const { original, width, height } = await loadEditorImage(source.url);
    const preview = await sharp(original).resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    if (!process.env.GOOGLE_AI_API_KEY) throw new Error('Image analysis is not configured.');
    const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_AI_API_KEY });
    const objects = await analyzeEditorImage(ai, preview);
    return NextResponse.json({ width, height, objects });
  } catch (error) {
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('[image-editor/analyze] Provider or image request failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
      status: typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
        ? error.status : undefined,
    });
    return NextResponse.json({ error: 'Could not analyze this image. Please try again.' }, { status: 500 });
  }
}
