import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError, requireGenerationClient } from '@/lib/flowClients';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { GoogleGenAI } from '@google/genai';
import { GOOGLE_ANALYSIS_IMAGE_POLICY } from '@/lib/providerImagePolicies';
import { prepareProviderInlineImage } from '@/lib/providerImages';

// Application safety budget, not a claim about every Gemini model's transport limit.
const INLINE_REQUEST_MAX_BYTES = 20_000_000;

// POST /api/google/image-to-prompt
// Analyzes an image and returns a descriptive text-to-image prompt.
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    await assertDailyBudget(user.id);

    const { imageUrl, length = 'auto', sourceId } = await request.json();
    if (typeof imageUrl !== 'string' || !imageUrl) return NextResponse.json({ error: 'imageUrl is required' }, { status: 400 });

    const lengthInstruction: Record<string, string> = {
      auto:   'Write a detailed, accurate text-to-image prompt that would recreate it. Describe the subject, composition, lighting, style, colors, and mood. Be precise and specific.',
      short:  'Write a concise text-to-image prompt in 1–2 sentences capturing the essential subject, style, and mood.',
      medium: 'Write a text-to-image prompt of moderate detail (around 40–60 words) covering the subject, composition, lighting, and style.',
      long:   'Write a comprehensive, highly detailed text-to-image prompt (80+ words) covering every visual element: subject, pose, composition, lighting, color palette, textures, background, style, and mood.',
    };

    const instruction = lengthInstruction[length] ?? lengthInstruction.auto;

    await requireGenerationClient(supabase, user.id, { sourceType: 'canvas', sourceId });
    const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_AI_API_KEY! });
    const { inlineData } = await prepareProviderInlineImage(user.id, imageUrl, GOOGLE_ANALYSIS_IMAGE_POLICY);

    const input = {
      model: 'gemini-3.7-flash',
      contents: [{
        role: 'user',
        parts: [
          { inlineData },
          {
            text: `Analyze this image and ${instruction} Return only the prompt text, nothing else.`,
          },
        ],
      }],
    };
    if (Buffer.byteLength(JSON.stringify(input)) > INLINE_REQUEST_MAX_BYTES) {
      throw new FlowClientError('The prepared image exceeds the analysis request limit. Please use a smaller image.', 413);
    }
    const response = await ai.models.generateContent(input);

    const prompt = response.text?.trim();
    if (!prompt) return NextResponse.json({ error: 'No prompt generated' }, { status: 500 });

    return NextResponse.json({ prompt });
  } catch (err) {
    { const response = budgetErrorResponse(err); if (response) return response; }
    if (err instanceof FlowClientError) return NextResponse.json({ error: err.message }, { status: err.status });
    const details = err instanceof Error ? err.message : JSON.stringify(err);
    console.error('[image-to-prompt] error:', details);
    return NextResponse.json({ error: 'Analysis failed', details }, { status: 500 });
  }
}
