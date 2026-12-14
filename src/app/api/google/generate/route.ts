import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError, requireGenerationClient } from '@/lib/flowClients';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { registerGenerationAttempt, type GenerationAttemptInput } from '@/lib/generationAttempt';
import { GoogleGenAI } from '@google/genai';
import { GOOGLE_IMAGE_MODELS } from '@/lib/api/models';
import { getSignedReadUrl } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';
import { readPromptSnapshot } from '@/lib/generationPromptHistory';
import { GOOGLE_INLINE_IMAGE_POLICY } from '@/lib/providerImagePolicies';
import { prepareProviderInlineImage } from '@/lib/providerImages';

// Application safety budgets include base64 expansion and the entire request.
const INLINE_REQUEST_MAX_BYTES = 20_000_000;
const MAX_REFERENCE_IMAGES = 14;

interface GenerateBody extends GenerationAttemptInput {
  model: string;
  prompt: string;
  aspectRatio?: string;
  numImages?: number;
  referenceImageUrls?: string[];
  sourceType: 'canvas' | 'chat';
  sourceId?: string;
  nodeId?: string;
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    await assertDailyBudget(user.id);

    const body: GenerateBody = await request.json();
    const {
      model,
      prompt,
      aspectRatio = '1:1',
      numImages = 1,
      referenceImageUrls = [],
      sourceType,
      sourceId,
      nodeId,
    } = body;

    const googleModelId = GOOGLE_IMAGE_MODELS[model];
    if (!googleModelId) {
      return NextResponse.json({ error: `Unknown Google model: ${model}` }, { status: 400 });
    }

    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 49_000) {
      throw new FlowClientError('Enter a prompt of up to 49,000 characters.');
    }
    if (!Array.isArray(referenceImageUrls) || referenceImageUrls.length > MAX_REFERENCE_IMAGES
      || referenceImageUrls.some(url => typeof url !== 'string')) {
      throw new FlowClientError(`Choose up to ${MAX_REFERENCE_IMAGES} reference images.`);
    }

    await requireGenerationClient(supabase, user.id, body);
    const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_AI_API_KEY! });

    const validRefUrls = referenceImageUrls.filter(Boolean);
    const aspectHint = aspectRatio !== '1:1' ? ` Use a ${aspectRatio} aspect ratio.` : '';
    const fullPrompt = prompt + aspectHint;
    const imageParts: Array<{ inlineData: { data: string; mimeType: string } }> = [];
    const imageBudget = Math.min(GOOGLE_INLINE_IMAGE_POLICY.maxBytes,
      Math.floor((INLINE_REQUEST_MAX_BYTES - Buffer.byteLength(fullPrompt) - 16_384) * 3 / 4 / Math.max(1, validRefUrls.length)));
    const policy = { ...GOOGLE_INLINE_IMAGE_POLICY,
      id: `${GOOGLE_INLINE_IMAGE_POLICY.id}-${imageBudget}`, maxBytes: imageBudget };
    // Decode references sequentially; fourteen full-resolution sources must not
    // all occupy decoded memory at once. Store only the compact inline copies.
    for (const url of validRefUrls) {
      const { inlineData } = await prepareProviderInlineImage(user.id, url, policy);
      imageParts.push({ inlineData });
    }
    const input = {
      model: googleModelId,
      contents: [{ role: 'user', parts: [{ text: fullPrompt }, ...imageParts] }],
      config: { responseModalities: ['TEXT', 'IMAGE'] },
    };
    if (Buffer.byteLength(JSON.stringify(input)) > INLINE_REQUEST_MAX_BYTES) {
      throw new FlowClientError('The prepared references exceed the image request limit. Remove a reference and try again.', 413);
    }
    await registerGenerationAttempt(supabase, user.id, body);

    const mediaUrls: string[] = [];

    for (let i = 0; i < numImages; i++) {
      const response = await ai.models.generateContent(input);

      const parts = response.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        if (!part.inlineData?.data) continue;

        const imageBytes = part.inlineData.data;
        const mimeType = part.inlineData.mimeType ?? 'image/png';
        const ext = mimeType.split('/')[1] ?? 'png';
        const binary = Buffer.from(imageBytes, 'base64');

        const genId = crypto.randomUUID();
        const objectPath = `${user.id}/${genId}.${ext}`;
        const gcsRef = await uploadMediaToGCS(binary, objectPath, mimeType);
        const signedUrl = await getSignedReadUrl(objectPath);

        await supabase.from('generations').insert({
          id: genId,
          user_id: user.id,
          source_type: sourceType,
          source_id: sourceId,
          node_id: nodeId,
          model,
          prompt,
          parameters: { aspectRatio, referenceCount: imageParts.length, promptSnapshot: readPromptSnapshot(body.promptSnapshot) },
          media_type: 'image',
          media_url: gcsRef,
          status: 'completed',
        });

        mediaUrls.push(signedUrl);
        break;
      }
    }

    if (mediaUrls.length === 0) {
      return NextResponse.json({ error: 'No images returned by the model' }, { status: 500 });
    }

    return NextResponse.json({ mediaUrls, status: 'completed' });
  } catch (err) {
    { const response = budgetErrorResponse(err); if (response) return response; }
    if (err instanceof FlowClientError) return NextResponse.json({ error: err.message }, { status: err.status });
    const details = err instanceof Error ? err.message : JSON.stringify(err);
    console.error('Google generate error:', details);
    return NextResponse.json({ error: 'Generation failed', details }, { status: 500 });
  }
}
