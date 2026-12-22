import { submitBudgetedFal } from '@/lib/budgetedFal';
import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { FlowClientError } from '@/lib/flowClients';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { registerGenerationAttempt, type GenerationAttemptInput } from '@/lib/generationAttempt';
import { fal } from '@fal-ai/client';
import { buildReferenceVideoInput } from '@/lib/api/referenceVideo';
import { FAL_MODELS, MODELS } from '@/lib/api/models';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { describeFalError } from '@/lib/falErrors';
import { getCustomImageSize, getTieredImageSize, type FalPricingRule } from '@/lib/falPricing';
import { currentImageModel, getGptImage26Size, gptImage26Output } from '@/lib/gptImage26';
import type { GenerateImageRequest } from '@/types';
import { validateSeedanceDraft } from '@/lib/seedanceDraft';
import { readPromptSnapshot } from '@/lib/generationPromptHistory';
import { imageOutputFormats, nanoBananaOutput, NANO_BANANA_SVG_ENDPOINT } from '@/lib/imageOutputFormats';

fal.config({ credentials: process.env.FAL_KEY });

interface GenerateRequestBody extends GenerateImageRequest, GenerationAttemptInput {
  sourceType: 'canvas' | 'chat';
  sourceId?: string;
  nodeId?: string;
  quality?: string;
  duration?: number;
  videoResolution?: string;
  /** Compatibility with canvas nodes saved before videoResolution was introduced. */
  seedanceResolution?: string;
  generateAudio?: boolean;
  draft?: boolean;
  startFrameUrl?: string;
  endFrameUrl?: string;
  slotIndex?: number;
  generationRunId?: string;
  generationMode?: 'reference-to-video';
  referenceDuration?: number | 'auto';
  referenceVideoUrls?: string[];
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    await assertDailyBudget(user.id);

    const body: GenerateRequestBody = await request.json();
    const { model: requestedModel, prompt, aspectRatio = '1:1', resolution = '1K', numImages = 1, referenceImageUrls = [], sourceType, sourceId, nodeId } = body;

    const model = currentImageModel(requestedModel);
    if (model === 'seedance-2-mini') {
      return NextResponse.json({ error: 'Seedance Mini is no longer available. Select Seedance 2.0 or 2.5 for US-hosted generation.' }, { status: 400 });
    }
    const modelConfig = FAL_MODELS[model as keyof typeof FAL_MODELS];
    if (!modelConfig) return NextResponse.json({ error: 'Unknown model' }, { status: 400 });
    const isMuse = model === 'muse-image-2-0';
    if (isMuse) {
      const config = MODELS[model];
      if (typeof prompt !== 'string' || !prompt.trim()) {
        return NextResponse.json({ error: 'Enter a prompt.' }, { status: 400 });
      }
      if (!config.supportedAspectRatios.includes(aspectRatio) || !config.supportedResolutions.includes(resolution)) {
        return NextResponse.json({ error: 'Invalid Muse Image 2.0 aspect ratio or resolution.' }, { status: 400 });
      }
      if (body.outputFormat !== undefined && !imageOutputFormats(model).includes(body.outputFormat)) {
        return NextResponse.json({ error: 'Muse Image 2.0 output format must be PNG, JPG or WebP.' }, { status: 400 });
      }
      if (!Array.isArray(referenceImageUrls) || referenceImageUrls.length > FAL_MODELS[model].maxReferenceImages
        || referenceImageUrls.some(url => typeof url !== 'string' || !url.trim())) {
        return NextResponse.json({ error: 'Provide up to 10 valid Muse Image 2.0 reference images.' }, { status: 400 });
      }
    }
    if (model === 'nano-banana-3') {
      if (typeof prompt !== 'string' || prompt.trim().length < 3 || prompt.length > 50_000) {
        return NextResponse.json({ error: 'Nano Banana 3 prompts must be between 3 and 50,000 characters.' }, { status: 400 });
      }
      const config = MODELS[model];
      if (!config.supportedAspectRatios.includes(aspectRatio) || !config.supportedResolutions.includes(resolution)) {
        return NextResponse.json({ error: 'Invalid Nano Banana 3 aspect ratio or resolution.' }, { status: 400 });
      }
    }
    let draft: boolean;
    try {
      draft = validateSeedanceDraft(model, body.draft);
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 400 });
    }

    const falHeaders = await getFalStorageHeaders({
      userId: user.id,
      sourceType,
      sourceId,
    });

    if (body.generationMode === 'reference-to-video') {
      let referenceRequest;
      try {
        referenceRequest = buildReferenceVideoInput({ ...body });
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid reference inputs.' }, { status: 400 });
      }
      const { endpoint, input } = referenceRequest;
      await registerGenerationAttempt(supabase, user.id, body);
      const { request_id } = await submitBudgetedFal(user.id, endpoint, { input, headers: falHeaders, usage: { sourceType, sourceId, nodeId, operation: 'generation' } });
      const { data: gen, error: insertError } = await supabase.from('generations').insert({
        user_id: user.id,
        source_type: sourceType,
        source_id: sourceId,
        node_id: nodeId,
        model,
        prompt,
        parameters: {
          generationMode: 'reference-to-video', endpoint, generationRunId: body.generationRunId,
          promptSnapshot: readPromptSnapshot(body.promptSnapshot),
          aspectRatio: input.aspect_ratio, resolution: input.resolution,
          // Keep duration numeric for history/recovery even though Veo sends "8s".
          duration: model === 'veo-3-1' ? 8 : input.duration, generateAudio: input.generate_audio ?? input.audio,
          referenceVideoUrls: body.referenceVideoUrls ?? [],
          ...(draft ? { draft: true, input } : {}),
        },
        reference_image_urls: referenceImageUrls,
        media_type: 'video', media_url: '', status: 'processing', fal_request_id: request_id,
      }).select().single();
      if (insertError) throw new Error(`Could not save queued generation: ${insertError.message}`);
      return NextResponse.json({ generationId: gen?.id, requestId: request_id, endpoint, status: 'pending' });
    }

    if (modelConfig.type === 'video') {
      // Video generation — submit async job
      const { startFrameUrl, endFrameUrl, generateAudio } = body;
      const hasImage = !!startFrameUrl;
      const isSeedance25 = model === 'seedance-2-5';
      const isSeedanceFlash = model === 'seedance-2-6-flash';
      const isSeedanceMini = model === 'seedance-2-mini';
      const isSeedance = model === 'seedance-2' || isSeedance25 || isSeedanceMini || isSeedanceFlash;
      const isOmni = model === 'google-omni-flash';
      const isKling = model === 'kling-3-pro';
      const isKling4 = model === 'kling-4';
      const isFlux3 = model === 'flux-3';
      const isMinimaxH3Max = model === 'minimax-h3-max';
      const isMinimaxH3 = model === 'minimax-h3' || isMinimaxH3Max;
      const isWan = model === 'wan-3-prime';
      const isVeo31 = model === 'veo-3-1';
      const videoAspectRatio = isVeo31 ? body.aspectRatio ?? (hasImage ? 'auto' : '16:9') : aspectRatio;
      const minimaxName = isMinimaxH3Max ? 'MiniMax H3 Max' : 'MiniMax H3';
      const defaultVideoResolution = isMinimaxH3Max ? '768P' : isMinimaxH3 ? '2K' : isKling || isKling4 ? '1080p' : '720p';
      const requestedVideoResolution = body.videoResolution
        ?? body.seedanceResolution
        ?? defaultVideoResolution;
      const videoResolution = draft ? '480p' : isSeedanceMini && requestedVideoResolution !== '720p'
        ? '720p'
        : requestedVideoResolution;
      const requestedDuration = body.duration ?? (isVeo31 ? 8 : 5);
      const duration = isSeedance && !isSeedanceFlash
        ? Math.min(isSeedance25 ? 30 : 15, requestedDuration < 4 ? 5 : requestedDuration)
        : requestedDuration;

      if (isSeedanceFlash) {
        if ([startFrameUrl, endFrameUrl].some(url => url !== undefined && (typeof url !== 'string' || !url.trim()))) {
          return NextResponse.json({ error: 'Provide valid frame URLs.' }, { status: 400 });
        }
        if (!Number.isInteger(duration) || duration < 4 || duration > 30) {
          return NextResponse.json({ error: 'Seedance 2.6 Flash duration must be an integer from 4 to 30 seconds.' }, { status: 400 });
        }
        if (!hasImage && !MODELS[model].supportedAspectRatios.includes(aspectRatio)) {
          return NextResponse.json({ error: 'Unsupported Seedance 2.6 Flash aspect ratio.' }, { status: 400 });
        }
        if ((prompt !== undefined && typeof prompt !== 'string') || (!hasImage && !prompt?.trim())) {
          return NextResponse.json({ error: 'Enter a prompt.' }, { status: 400 });
        }
        if (endFrameUrl && !hasImage) {
          return NextResponse.json({ error: 'Connect a start frame to use an end frame.' }, { status: 400 });
        }
        if (generateAudio !== undefined && typeof generateAudio !== 'boolean') {
          return NextResponse.json({ error: 'Generate audio must be a boolean.' }, { status: 400 });
        }
      }

      if (isVeo31) {
        if (typeof prompt !== 'string' || !prompt.trim()) {
          return NextResponse.json({ error: 'Enter a prompt.' }, { status: 400 });
        }
        if (prompt.length > 20_000) {
          return NextResponse.json({ error: 'Google Veo 3.1 prompts must be at most 20,000 characters.' }, { status: 400 });
        }
        if (![4, 6, 8].includes(duration)) {
          return NextResponse.json({ error: 'Google Veo 3.1 duration must be 4, 6, or 8 seconds.' }, { status: 400 });
        }
        if (!(hasImage ? ['auto', '16:9', '9:16'] : ['16:9', '9:16']).includes(videoAspectRatio)) {
          return NextResponse.json({ error: 'Google Veo 3.1 supports 16:9 and 9:16, or Auto with a start frame.' }, { status: 400 });
        }
        if (startFrameUrl !== undefined && (typeof startFrameUrl !== 'string' || !startFrameUrl.trim())) {
          return NextResponse.json({ error: 'Provide a valid start frame URL.' }, { status: 400 });
        }
        if (endFrameUrl) {
          return NextResponse.json({ error: 'Google Veo 3.1 image-to-video accepts a start frame only. Disconnect the end frame.' }, { status: 400 });
        }
        if (generateAudio !== undefined && typeof generateAudio !== 'boolean') {
          return NextResponse.json({ error: 'Generate audio must be a boolean.' }, { status: 400 });
        }
        if (body.negativePrompt !== undefined && typeof body.negativePrompt !== 'string') {
          return NextResponse.json({ error: 'Negative prompt must be text.' }, { status: 400 });
        }
      }

      if (isKling4) {
        if (!Number.isInteger(duration) || duration < 3 || duration > 30) {
          return NextResponse.json({ error: 'Kling v4 duration must be an integer from 3 to 30 seconds.' }, { status: 400 });
        }
        if (!hasImage && !['16:9', '9:16', '1:1', '21:9'].includes(aspectRatio)) {
          return NextResponse.json({ error: 'Kling v4 does not support that aspect ratio.' }, { status: 400 });
        }
        if (!hasImage && (typeof prompt !== 'string' || !prompt.trim())) {
          return NextResponse.json({ error: 'Enter a prompt.' }, { status: 400 });
        }
        if (endFrameUrl && !hasImage) {
          return NextResponse.json({ error: 'Connect a start frame to use an end frame with Kling v4.' }, { status: 400 });
        }
      }

      if (isOmni && !['16:9', '9:16'].includes(aspectRatio)) {
        return NextResponse.json(
          { error: 'Google Omni Flash supports only 16:9 and 9:16 aspect ratios.' },
          { status: 400 }
        );
      }

      if (isOmni && (!Number.isInteger(duration) || duration < 3 || duration > 10)) {
        return NextResponse.json(
          { error: 'Google Omni Flash duration must be an integer from 3 to 10 seconds.' },
          { status: 400 }
        );
      }

      if (isFlux3 && (!Number.isInteger(duration) || duration < 5 || duration > 20)) {
        return NextResponse.json(
          { error: 'FLUX.3 duration must be an integer from 5 to 20 seconds.' },
          { status: 400 }
        );
      }

      if (isMinimaxH3 && (!Number.isInteger(duration) || duration < 5 || duration > 15)) {
        return NextResponse.json(
          { error: `${minimaxName} duration must be an integer from 5 to 15 seconds.` },
          { status: 400 }
        );
      }

      if (isWan && (!Number.isInteger(duration) || duration < 2 || duration > 30)) {
        return NextResponse.json(
          { error: 'Wan 3.0 Prime duration must be an integer from 2 to 30 seconds.' },
          { status: 400 }
        );
      }

      const allowedResolutions = isFlux3 || isWan || isKling4 || isSeedanceFlash
        ? ['720p', '1080p']
        : isMinimaxH3Max
          ? ['480P', '768P']
        : isMinimaxH3
          ? ['768P', '2K']
          : isVeo31
            ? ['720p', '1080p', '4k']
          : isSeedance25
            ? ['480p', '720p', '1080p', '4k']
            : isSeedanceMini
              ? ['720p']
            : isSeedance
              ? ['720p', '1080p', '4k']
              : isKling
                ? ['1080p']
                : isOmni
                  ? ['360p', '720p', '1080p', '4k']
                  : ['720p'];
      if (!allowedResolutions.includes(videoResolution)) {
        return NextResponse.json(
          { error: `${modelConfig.type === 'video' ? model : 'Video model'} does not support ${videoResolution} resolution.` },
          { status: 400 }
        );
      }

      const fluxAspectRatios = ['21:9', '2:1', '16:9', '4:3', '1:1', '3:4', '9:16'];
      if (isFlux3 && !fluxAspectRatios.includes(aspectRatio)) {
        return NextResponse.json(
          { error: `FLUX.3 does not support the ${aspectRatio} aspect ratio.` },
          { status: 400 }
        );
      }

      const minimaxAspectRatios = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
      if (isMinimaxH3 && !hasImage && !minimaxAspectRatios.includes(aspectRatio)) {
        return NextResponse.json(
          { error: `${minimaxName} does not support the ${aspectRatio} aspect ratio.` },
          { status: 400 }
        );
      }

      const wanAspectRatios = ['16:9', '4:3', '1:1', '3:4', '9:16'];
      if (isWan && !hasImage && !wanAspectRatios.includes(aspectRatio)) {
        return NextResponse.json(
          { error: `Wan 3.0 Prime does not support the ${aspectRatio} aspect ratio.` },
          { status: 400 }
        );
      }

      const endpoint = hasImage && 'imageToVideoEndpoint' in modelConfig
        ? modelConfig.imageToVideoEndpoint
        : modelConfig.endpoint;

      const videoInput: Record<string, unknown> = { prompt };
      if (isVeo31) {
        Object.assign(videoInput, {
          aspect_ratio: videoAspectRatio,
          duration: `${duration}s`,
          resolution: videoResolution,
          generate_audio: generateAudio !== false,
          ...(startFrameUrl ? { image_url: startFrameUrl } : {}),
          ...(body.negativePrompt ? { negative_prompt: body.negativePrompt } : {}),
        });
      } else if (isKling4) {
        Object.assign(videoInput, {
          ...(!hasImage ? { aspect_ratio: aspectRatio } : {}),
          duration,
          resolution: videoResolution,
          ...(startFrameUrl ? { start_image_url: startFrameUrl } : {}),
          ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
        });
      } else if (isOmni) {
        Object.assign(videoInput, {
          aspect_ratio: aspectRatio,
          duration,
          resolution: videoResolution,
          ...(startFrameUrl ? { image_url: startFrameUrl } : {}),
          ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
        });
      } else if (isKling) {
        Object.assign(videoInput, {
          ...(!hasImage ? { aspect_ratio: aspectRatio } : {}),
          duration: String(duration),
          generate_audio: generateAudio !== false,
          ...(startFrameUrl ? { start_image_url: startFrameUrl } : {}),
          ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
        });
      } else if (isSeedance) {
        Object.assign(videoInput, {
          ...(!hasImage ? { aspect_ratio: aspectRatio } : {}),
          duration: String(duration),
          ...(startFrameUrl ? { image_url: startFrameUrl } : {}),
          ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
          generate_audio: generateAudio !== false,
          resolution: videoResolution,
          ...(draft ? { draft: true } : {}),
        });
      } else if (isFlux3) {
        Object.assign(videoInput, {
          aspect_ratio: aspectRatio,
          duration,
          resolution: videoResolution,
          generate_audio: generateAudio !== false,
          ...(startFrameUrl ? { image_url: startFrameUrl } : {}),
        });
      } else if (isMinimaxH3) {
        Object.assign(videoInput, {
          ...(!hasImage ? { aspect_ratio: aspectRatio } : {}),
          duration,
          resolution: videoResolution,
          ...(startFrameUrl ? { image_url: startFrameUrl } : {}),
          ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
        });
      } else if (isWan) {
        // With a start frame the aspect ratio is left at Fal's "adaptive"
        // default so the video follows the input image.
        Object.assign(videoInput, {
          ...(!hasImage ? { aspect_ratio: aspectRatio } : {}),
          duration,
          resolution: videoResolution,
          audio: generateAudio !== false,
          ...(startFrameUrl ? { start_image_url: startFrameUrl } : {}),
          ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
        });
      }

      await registerGenerationAttempt(supabase, user.id, body);
      const { request_id } = await submitBudgetedFal(user.id, endpoint as string, {
        input: videoInput,
        headers: falHeaders, usage: { sourceType, sourceId, nodeId, operation: 'generation' },
      });

      const { data: gen, error: insertError } = await supabase
        .from('generations')
        .insert({
          user_id: user.id,
          source_type: sourceType,
          source_id: sourceId,
          node_id: nodeId,
          model,
          prompt,
          parameters: {
            generationRunId: body.generationRunId, aspectRatio: draft || isSeedanceFlash ? videoInput.aspect_ratio ?? 'auto' : videoAspectRatio,
            promptSnapshot: readPromptSnapshot(body.promptSnapshot),
            resolution: videoResolution, duration, endpoint,
            ...(isVeo31 || isSeedanceFlash ? { generateAudio: generateAudio !== false } : {}),
            ...(draft ? { draft: true, input: videoInput, generateAudio: generateAudio !== false } : {}),
          },
          reference_image_urls: referenceImageUrls,
          media_type: 'video',
          media_url: '',
          status: 'processing',
          fal_request_id: request_id,
        })
        .select()
        .single();

      if (insertError) {
        throw new Error(`Could not save queued generation: ${insertError.message}`);
      }

      return NextResponse.json({
        generationId: gen?.id,
        requestId: request_id,
        endpoint,
        status: 'pending',
      });
    }

    // Image generation
    const useEditEndpoint = referenceImageUrls.length > 0 && 'editEndpoint' in modelConfig;
    const useStyleEndpoint = referenceImageUrls.length > 0 && 'styleReferenceEndpoint' in modelConfig;
    const isNanoSvg = model === 'nano-banana-3' && body.outputFormat === 'svg';
    const endpoint = isNanoSvg ? NANO_BANANA_SVG_ENDPOINT : useEditEndpoint
      ? modelConfig.editEndpoint
      : useStyleEndpoint
        ? modelConfig.styleReferenceEndpoint
        : modelConfig.endpoint;
    const usesAspectRatio = 'usesAspectRatio' in modelConfig && modelConfig.usesAspectRatio;
    const supportsResolution = 'supportsResolution' in modelConfig && (modelConfig as { supportsResolution: boolean }).supportsResolution;
    const usesImageSize = 'usesImageSize' in modelConfig && modelConfig.usesImageSize;
    const editImageParam = 'editImageParam' in modelConfig ? (modelConfig as { editImageParam: string }).editImageParam : null;
    const styleReferenceParam = 'styleReferenceParam' in modelConfig ? modelConfig.styleReferenceParam : null;
    const styleReferenceShape = 'styleReferenceShape' in modelConfig ? modelConfig.styleReferenceShape : 'urls';
    const hasOwnQuality = 'hasOwnQuality' in modelConfig && (modelConfig as { hasOwnQuality: boolean }).hasOwnQuality;
    const maxReferenceImages = 'maxReferenceImages' in modelConfig
      ? modelConfig.maxReferenceImages
      : undefined;
    // Models with a custom `image_size` (Seedream, Qwen) scale the shared UI
    // tiers into their own total-pixel range, which lives on the pricing rule.
    const pricingRule = modelConfig.pricing as FalPricingRule | undefined;
    const isGptImage26 = model === 'gpt-image-2-6';
    let outputSettings: ReturnType<typeof gptImage26Output> | undefined;
    let nanoOutput: Record<string, string> | undefined;
    if (model === 'nano-banana-3') {
      try { nanoOutput = nanoBananaOutput(body.outputFormat); }
      catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: 400 }); }
    }
    if (isGptImage26) {
      try {
        outputSettings = gptImage26Output(body.outputFormat);
      } catch (error) {
        return NextResponse.json({ error: (error as Error).message }, { status: 400 });
      }
    }
    const gptImageSize = isGptImage26
      ? getGptImage26Size(aspectRatio, resolution, outputSettings!.output_format) : null;
    if (isGptImage26 && !gptImageSize) {
      return NextResponse.json({ error: 'Invalid GPT Image 2.6 aspect ratio or resolution.' }, { status: 400 });
    }
    const size = gptImageSize ?? (usesImageSize && pricingRule?.kind === 'custom-image-size'
      ? getCustomImageSize(aspectRatio, resolution, pricingRule)
      : null) ?? getTieredImageSize(aspectRatio, resolution, 'imageSizeMultiple' in modelConfig ? modelConfig.imageSizeMultiple : 1);
    if (!size) return NextResponse.json({ error: 'Invalid image aspect ratio.' }, { status: 400 });
    const { width, height } = size;

    console.log('[fal/generate] endpoint:', endpoint, '| refs:', referenceImageUrls.length, '| usesAspectRatio:', usesAspectRatio, '| editImageParam:', editImageParam);

    const baseInput: Record<string, unknown> = {
      prompt,
      ...outputSettings,
      ...nanoOutput,
      ...(isMuse ? { output_format: body.outputFormat ?? 'png' } : {}),
      ...(usesAspectRatio
        ? { aspect_ratio: aspectRatio, ...(supportsResolution ? { resolution } : {}) }
        : usesImageSize
          ? { image_size: { width, height } }
          : hasOwnQuality
            ? { image_size: { width, height }, quality: body.quality ?? 'high' }
            : { image_size: { width, height }, num_inference_steps: body.quality === 'high' ? 40 : body.quality === 'low' ? 20 : 28 }),
      ...(!isMuse && body.negativePrompt ? { negative_prompt: body.negativePrompt } : {}),
    };

    if (referenceImageUrls[0]) {
      const usableReferenceImageUrls = referenceImageUrls.filter(Boolean);
      if (styleReferenceParam) {
        // Style-only models: Krea takes weighted `{ image_url, strength }`
        // entries, Recraft takes plain URLs on its style endpoint.
        const styleUrls = usableReferenceImageUrls.slice(0, maxReferenceImages ?? usableReferenceImageUrls.length);
        baseInput[styleReferenceParam] = styleReferenceShape === 'weighted'
          ? styleUrls.map((url) => ({ image_url: url, strength: 1 }))
          : styleUrls;
      } else if (editImageParam === 'image_urls') {
        baseInput.image_urls = maxReferenceImages === undefined
          ? usableReferenceImageUrls
          : usableReferenceImageUrls.slice(0, maxReferenceImages);
      } else {
        baseInput.image_url = referenceImageUrls[0];
      }
    }

    // Always submit image work asynchronously. Keeping this route open until
    // Fal finishes lets the deployment or browser time out even though the
    // queued job is still healthy (and may later complete successfully).
    const pendingRequests: Array<{ requestId: string; generationId?: string; endpoint: string }> = [];

    for (let i = 0; i < numImages; i++) {
        console.log(`[fal/generate] queue image ${i + 1}/${numImages}`);
      await registerGenerationAttempt(supabase, user.id, body);
      const { request_id } = await submitBudgetedFal(user.id, endpoint as string, {
        input: baseInput,
        headers: falHeaders, usage: { sourceType, sourceId, nodeId, operation: 'generation' },
      });
      const { data: gen, error: insertError } = await supabase
        .from('generations')
        .insert({
          user_id: user.id,
          source_type: sourceType,
          source_id: sourceId,
          node_id: nodeId,
          model,
          prompt,
          parameters: {
            generationRunId: body.generationRunId, aspectRatio, resolution, endpoint, slotIndex: body.slotIndex,
            promptSnapshot: readPromptSnapshot(body.promptSnapshot),
            ...(model === 'nano-banana-3' || isMuse ? { outputFormat: body.outputFormat ?? 'png' } : {}),
            ...(outputSettings ? { outputFormat: outputSettings.output_format,
              ...(outputSettings.output_format === 'gif' ? {
                frameCount: outputSettings.frame_count, frameDurationMs: outputSettings.frame_duration_ms,
              } : {}) } : {}),
          },
          reference_image_urls: referenceImageUrls,
          media_type: 'image',
          media_url: '',
          // Nano Banana 3 tiers use pixel area, not a fixed long edge. Save
          // exact dimensions from the result instead of displaying a guess.
          width: model === 'nano-banana-3' ? null : width,
          height: model === 'nano-banana-3' ? null : height,
          status: 'processing',
          fal_request_id: request_id,
        })
        .select('id')
        .single();

      if (insertError) {
        throw new Error(`Could not save queued generation: ${insertError.message}`);
      }

      pendingRequests.push({
        requestId: request_id,
        generationId: gen?.id,
        endpoint: endpoint as string,
      });
    }

    return NextResponse.json({
      generationId: pendingRequests[0]?.generationId,
      requestId: pendingRequests[0]?.requestId,
      endpoint,
      requests: pendingRequests,
      status: 'pending',
    });
  } catch (err) {
    { const response = budgetErrorResponse(err); if (response) return response; }
    if (err instanceof FlowClientError) return NextResponse.json({ error: err.message }, { status: err.status });
    const details = describeFalError(err);
    console.error('Generation error:', details);
    return NextResponse.json({ error: 'Generation failed', details }, { status: 500 });
  }
}
