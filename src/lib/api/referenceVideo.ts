import type { FalEndpointPrice, FalPricingRule, FalMediaMetadata } from '@/lib/falPricing';
import { validateSeedanceDraft, SEEDANCE_DRAFT_COMPLETE_ENDPOINT, LEGACY_SEEDANCE_DRAFT_COMPLETE_ENDPOINT } from '@/lib/seedanceDraft';

// Source schemas: https://fal.ai/models/{endpoint}/api (including OpenAPI bounds).
// Pricing: https://fal.ai/models/{endpoint} (live base rates come from the pricing API).
// Kept separate from text/image-to-video: references do not select a start frame.
export interface ReferenceVideoModel {
  provider?: 'fal';
  id: string;
  name: string;
  endpoint: string;
  pricing: FalPricingRule;
  /** Estimate-only fallback from the endpoint page, checked 2026-10-10. */
  estimatedUnitPrice: number;
  aspectRatios: string[];
  resolutions: string[];
  minDuration: number;
  maxDuration: number;
  defaultDuration: number | 'auto';
  /** Curated duration choices shown by this node and accepted on submission. */
  durationOptions?: number[];
  defaultAspectRatio: string;
  defaultResolution: string;
  autoDuration?: 'auto' | 'null';
  /** Veo encodes seconds as e.g. "8s" instead of a number. */
  durationSuffix?: 's';
  audioParam?: 'generate_audio' | 'audio';
  imageParam: 'image_urls' | 'reference_image_urls';
  videoParam?: 'video_urls' | 'reference_video_urls';
  maxImages: number;
  maxVideos: number;
  maxReferences: number;
  maxPromptLength?: number;
  referenceHint: string;
  videoHint: string;
}

const REFERENCE_DURATION_CHOICES = [4, 5, 8, 10, 12, 15, 20, 25, 30];

const seedanceAspects = ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const seedance25And26References = {
  aspectRatios: seedanceAspects,
  minDuration: 4, maxDuration: 30, defaultDuration: 5,
  defaultAspectRatio: 'auto', defaultResolution: '720p', autoDuration: 'auto',
  audioParam: 'generate_audio', imageParam: 'image_urls', videoParam: 'video_urls',
  maxImages: 30, maxVideos: 10, maxReferences: 50,
  referenceHint: 'Refer to images as @Image1, @Image2 and videos as @Video1, @Video2.',
  videoHint: 'MP4/MOV, 1.8–30.2s per clip and 30.2s total. Up to 200 MB each. 300–6,000 px per side, aspect ratio 0.4–2.5, 24–60 fps.',
} as const;

// https://fal.ai/models/bytedance/seedance-2.6/reference-to-video/api
export const SEEDANCE_26_PRICING = {
  kind: 'seedance-reference', fps: 24, tokensPerUnit: 1000, estimatedUnitPriceUsd: 0.0234,
  resolutionRateMultipliers: { '720p': 1, '1080p': 0.0256 / 0.0234, '4k': 0.0104 / 0.0234 },
  referenceVideoRateMultipliers: { '720p': 0.0140 / 0.0234, '1080p': 0.0154 / 0.0256, '4k': 0.0064 / 0.0104 },
} satisfies FalPricingRule;

// https://fal.ai/models/alibaba/happy-wan/prime/reference-to-video/api
export const HAPPY_WAN_PROMPT_LIMIT = 25_000;
export const HAPPY_WAN_PRIME_PRICING = {
  kind: 'video-seconds-rates',
  resolutionRatesUsd: { '480p': 0.068, '720p': 0.14, '1080p': 0.28, '4k': 0.51 },
  hdrResolutionRatesUsd: { '4k': 0.59 },
  inputVideoRatesUsd: { '480p': 0.0408, '720p': 0.084, '1080p': 0.168, '4k': 0.31 },
} satisfies FalPricingRule;

export function supportsVideoHdr(model: string, resolution?: string) {
  return model === 'happy-wan-prime' && resolution === '4k';
}

export function validateVideoHdr(model: string, resolution: string, hdr: unknown) {
  if (hdr !== undefined && typeof hdr !== 'boolean') throw new Error('HDR must be a boolean.');
  if (hdr && !supportsVideoHdr(model, resolution)) throw new Error('HDR requires Happy Wan Prime at 4K.');
  return hdr === true;
}

export const REFERENCE_VIDEO_MODELS: ReferenceVideoModel[] = [
  {
    id: 'happy-wan-prime', name: 'Happy Wan Prime',
    endpoint: 'alibaba/happy-wan/prime/reference-to-video',
    estimatedUnitPrice: HAPPY_WAN_PRIME_PRICING.resolutionRatesUsd['1080p'],
    pricing: HAPPY_WAN_PRIME_PRICING,
    aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    resolutions: ['480p', '720p', '1080p', '4k'],
    minDuration: 2, maxDuration: 45, defaultDuration: 5,
    defaultAspectRatio: 'adaptive', defaultResolution: '1080p', autoDuration: 'null',
    audioParam: 'audio', imageParam: 'reference_image_urls', videoParam: 'reference_video_urls',
    maxImages: 50, maxVideos: 10, maxReferences: 60, maxPromptLength: HAPPY_WAN_PROMPT_LIMIT,
    referenceHint: 'Refer to images as Image 1, Image 2 and videos as Video 1, Video 2.',
    videoHint: 'Each clip must be 2–45 seconds, 24–60 fps and at most 100 MB. Use up to 45 seconds of video in total.',
  },
  {
    ...seedance25And26References,
    id: 'seedance-2-6', name: 'Seedance 2.6',
    endpoint: 'bytedance/seedance-2.6/reference-to-video',
    estimatedUnitPrice: SEEDANCE_26_PRICING.estimatedUnitPriceUsd,
    pricing: SEEDANCE_26_PRICING,
    resolutions: ['720p', '1080p', '4k'],
  },
  {
    ...seedance25And26References,
    id: 'seedance-2-5', name: 'Seedance 2.5',
    endpoint: 'bytedance/seedance-2.5/us/reference-to-video',
    estimatedUnitPrice: 0.0214,
    // Published 4K rates: $0.0094/1K tokens, or $0.0058 with video references.
    // Source: https://fal.ai/models/bytedance/seedance-2.5/us/reference-to-video (2026-12-11).
    pricing: {
      kind: 'seedance-reference', fps: 24, tokensPerUnit: 1000,
      resolutionRateMultipliers: { '480p': 1, '720p': 1, '1080p': 0.0234 / 0.0214, '4k': 0.0094 / 0.0214 },
      referenceVideoRateMultipliers: { '480p': 0.0128 / 0.0214, '720p': 0.0128 / 0.0214, '1080p': 0.0140 / 0.0234, '4k': 0.0058 / 0.0094 },
    },
    resolutions: ['480p', '720p', '1080p', '4k'],
    durationOptions: REFERENCE_DURATION_CHOICES,
  },
  {
    id: 'seedance-2', name: 'Seedance 2.0',
    endpoint: 'bytedance/seedance-2.0/us/reference-to-video',
    estimatedUnitPrice: 0.014,
    pricing: {
      kind: 'seedance-reference', fps: 24, tokensPerUnit: 1000,
      resolutionRateMultipliers: { '480p': 1, '720p': 1, '1080p': 0.0154 / 0.014, '4k': 0.008 / 0.014 },
      referenceVideoRateMultipliers: { '480p': 0.614, '720p': 0.614, '1080p': 0.614, '4k': 0.614 },
    },
    aspectRatios: seedanceAspects, resolutions: ['480p', '720p', '1080p', '4k'],
    minDuration: 4, maxDuration: 15, defaultDuration: 5,
    durationOptions: REFERENCE_DURATION_CHOICES.filter(seconds => seconds <= 15),
    defaultAspectRatio: 'auto', defaultResolution: '720p', autoDuration: 'auto',
    audioParam: 'generate_audio', imageParam: 'image_urls', videoParam: 'video_urls',
    maxImages: 9, maxVideos: 3, maxReferences: 12,
    referenceHint: 'Refer to images as @Image1, @Image2 and videos as @Video1, @Video2.',
    videoHint: 'MP4/MOV, 2–15s combined, under 50 MB total; approximately 480p–720p.',
  },
  {
    id: 'wan-3-prime', name: 'Wan 3.0 Prime',
    endpoint: 'alibaba/wan-3.0-prime/reference-to-video',
    estimatedUnitPrice: 0.28,
    // Use the same 1080p pricing API base rate as Wan's other video endpoints.
    pricing: { kind: 'video-seconds', resolutionMultipliers: { '480p': 0.068 / 0.28, '720p': 0.14 / 0.28, '1080p': 1 } },
    aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16'],
    resolutions: ['480p', '720p', '1080p'],
    minDuration: 2, maxDuration: 30, defaultDuration: 5,
    durationOptions: REFERENCE_DURATION_CHOICES,
    defaultAspectRatio: 'adaptive', defaultResolution: '1080p', autoDuration: 'null',
    audioParam: 'audio', imageParam: 'reference_image_urls', videoParam: 'reference_video_urls',
    maxImages: 10, maxVideos: 5, maxReferences: 15,
    referenceHint: 'Refer to images as Image 1, Image 2 and videos as Video 1, Video 2.',
    videoHint: 'At most 15 seconds combined; each clip must be at least 16 fps.',
  },
  {
    id: 'veo-3-1', name: 'Google Veo 3.1',
    endpoint: 'fal-ai/veo3.1/reference-to-video',
    estimatedUnitPrice: 0.20,
    // Standard-tier rates: https://fal.ai/models/fal-ai/veo3.1 (2026-11-25).
    pricing: {
      kind: 'video-seconds-rates',
      resolutionRatesUsd: { '720p': 0.20, '1080p': 0.20, '4k': 0.40 },
      audioResolutionRatesUsd: { '720p': 0.40, '1080p': 0.40, '4k': 0.60 },
    },
    aspectRatios: ['16:9', '9:16'], resolutions: ['720p', '1080p', '4k'],
    minDuration: 8, maxDuration: 8, defaultDuration: 8, durationOptions: [8], durationSuffix: 's',
    defaultAspectRatio: '16:9', defaultResolution: '720p',
    audioParam: 'generate_audio', imageParam: 'image_urls',
    maxImages: 3, maxVideos: 0, maxReferences: 3, maxPromptLength: 20_000,
    referenceHint: 'Use up to 3 images for consistent subjects. Images must be at most 8 MB each.',
    videoHint: 'Google Veo 3.1 accepts image references only. Disconnect video references to generate.',
  },
  {
    id: 'kling-4', name: 'Kling v4',
    endpoint: 'kling/v4/reference-to-video',
    estimatedUnitPrice: 0.235,
    // Published rates checked 2026-11-11: https://fal.ai/models/kling/v4/reference-to-video
    pricing: {
      kind: 'video-seconds-rates',
      resolutionRatesUsd: { '720p': 0.157, '1080p': 0.235 },
      referenceVideoRatesUsd: { '720p': 0.094, '1080p': 0.141 },
      minimumOutputDurationMultiplier: 2,
    },
    aspectRatios: ['auto', '16:9', '9:16', '1:1', '21:9'], resolutions: ['720p', '1080p'],
    minDuration: 3, maxDuration: 30, defaultDuration: 5,
    defaultAspectRatio: '16:9', defaultResolution: '1080p',
    imageParam: 'image_urls', videoParam: 'video_urls',
    maxImages: 10, maxVideos: 5, maxReferences: 15,
    referenceHint: 'Refer to images as @Image1, @Image2 and videos as @Video1, @Video2.',
    videoHint: 'Each clip must be 3–30 seconds, with at most 30 seconds combined.',
  },
  {
    id: 'minimax-h3-max', name: 'MiniMax H3 Max',
    endpoint: 'minimax/h3-max/reference-to-video',
    estimatedUnitPrice: 0.08,
    pricing: {
      kind: 'video-reference-tokens',
      resolutionMultipliers: { '480P': 5 / 8, '768P': 1, '1080P': 2 },
      includedReferenceTokens: 4096,
      // $0.02/1K reference tokens relative to the endpoint's $0.08/s base rate.
      referenceTokenRateMultiplier: 0.02 / 0.08 / 1000,
      // 768p and 1080p share reference billing. These are Fal's examples
      // for 24 fps, 16:9 clips; intermediate durations are estimates.
      referenceVideoTokens: {
        '480P': { 2: 4680, 5: 12480, 10: 26130, 15: 39780 },
        '768P': { 2: 12096, 5: 32256, 10: 67536, 15: 102816 },
        '1080P': { 2: 12096, 5: 32256, 10: 67536, 15: 102816 },
      },
    },
    aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    resolutions: ['480P', '768P', '1080P'],
    minDuration: 5, maxDuration: 15, defaultDuration: 5,
    defaultAspectRatio: 'adaptive', defaultResolution: '768P',
    imageParam: 'reference_image_urls', videoParam: 'reference_video_urls',
    maxImages: 9, maxVideos: 3, maxReferences: 12,
    referenceHint: 'Refer to images as Image 1, Image 2 and videos as Video 1, Video 2.',
    videoHint: 'Each clip must be 2–15 seconds, with at most 15 seconds combined.',
  },
];

// Keep the Fal catalog above separate. It also drives Fal endpoint registration,
// pricing and request validation, none of which apply to connected accounts.
const GENJUTSU = {
  id: 'higgsfield-genjutsu', name: 'Higgsfield Genjutsu', provider: 'higgsfield' as const,
  endpoint: 'higgsfield/genjutsu',
  resolutions: ['480p', '720p', '1080p'], defaultResolution: '720p',
  maxVideos: 1,
  videoHint: 'Use one 4–30 second source clip. Its framing and timing determine the output.',
};

export const GENJUTSU_MODES = [
  { id: 'motion-transfer', name: 'Motion transfer', maxImages: 30,
    hint: 'Apply the clip’s movement to new characters or a new scene.',
    placeholder: 'Optional · Describe the new scene or characters…' },
  { id: 'object-swap', name: 'Object swap', maxImages: 30,
    hint: 'Connect images of the replacement. The rest of the shot stays in place.',
    placeholder: 'Optional · Describe what to replace and what to keep…' },
  { id: 'restyle', name: 'Restyle', maxImages: 5, placeholder: undefined,
    hint: 'Choose a style for the entire clip. Character images are optional.' },
] as const;

const afterSeedance = REFERENCE_VIDEO_MODELS.findIndex(model => model.id === 'seedance-2') + 1;
export const REFERENCE_VIDEO_OPTIONS = [
  ...REFERENCE_VIDEO_MODELS.slice(0, afterSeedance),
  GENJUTSU,
  ...REFERENCE_VIDEO_MODELS.slice(afterSeedance),
];

export function getReferenceVideoModel(model: string, genjutsuMode?: unknown) {
  if (model === GENJUTSU.id) {
    const mode = GENJUTSU_MODES.find(option => option.id === genjutsuMode) ?? GENJUTSU_MODES[0];
    return { ...GENJUTSU, mode, maxImages: mode.maxImages, maxReferences: mode.maxImages + 1 };
  }
  return REFERENCE_VIDEO_MODELS.find(option => option.id === model);
}

/** Give immediate feedback for invalid connections, including after a mode change. */
export function genjutsuInputError(
  mode: typeof GENJUTSU_MODES[number], imageCount: number, videoCount: number,
  clip: FalMediaMetadata | null | undefined, prompt: string, hasPreset: boolean,
) {
  if (videoCount !== 1) return 'Connect exactly one source video.';
  if (mode.id !== 'restyle' && !imageCount) return 'Connect at least one reference image.';
  if (imageCount > mode.maxImages) return `${mode.name} accepts up to ${mode.maxImages} reference images.`;
  if (mode.id === 'restyle' && !hasPreset) return 'Choose an available style for Restyle.';
  if (prompt.length > 10_000) return 'Shorten the instructions to 10,000 characters.';
  if (clip?.duration !== undefined && (clip.duration < 4 || clip.duration > 30)) {
    return 'Use a source video between 4 and 30 seconds long.';
  }
  if (mode.id === 'object-swap' && clip && clip.width * clip.height < 409_600) {
    return 'Object swap needs at least 409,600 pixels per frame. Try a 720p clip.';
  }
}

/** Never use these fallback rates to persist actual completed-job billing. */
export function getReferenceVideoEstimatePrice(endpoint: string, livePrice?: FalEndpointPrice): FalEndpointPrice | undefined {
  if (livePrice && livePrice.currency === 'USD' && Number.isFinite(livePrice.unitPrice) && livePrice.unitPrice > 0) return livePrice;
  const completion = [SEEDANCE_DRAFT_COMPLETE_ENDPOINT, LEGACY_SEEDANCE_DRAFT_COMPLETE_ENDPOINT].includes(endpoint);
  if (completion || ['bytedance/seedance-2.5/us/text-to-video', 'bytedance/seedance-2.5/us/image-to-video'].includes(endpoint)) {
    return { endpointId: endpoint, unitPrice: completion ? 0.0234 : 0.0214,
      currency: 'USD', unit: '1000 tokens' };
  }
  const model = REFERENCE_VIDEO_MODELS.find(model => model.endpoint === endpoint);
  return model ? {
    endpointId: endpoint, unitPrice: model.estimatedUnitPrice, currency: 'USD',
    unit: model.pricing.kind === 'seedance-reference' ? '1000 tokens' : 'second',
  } : livePrice;
}

export function referenceDurationOptions(model: ReferenceVideoModel): Array<number | 'auto'> {
  if (model.durationOptions) return model.durationOptions;
  return [
    ...(model.autoDuration ? ['auto' as const] : []),
    ...Array.from({ length: model.maxDuration - model.minDuration + 1 }, (_, i) => model.minDuration + i),
  ];
}

/** Check available metadata without blocking submissions while clips are loading. */
export function happyWanClipError(clips: (FalMediaMetadata | null)[]) {
  let total = 0;
  for (const [index, clip] of clips.entries()) {
    if (clip?.duration === undefined || !Number.isFinite(clip.duration)) continue;
    if (clip.duration < 2 || clip.duration > 45) {
      return `Video ${index + 1} must be between 2 and 45 seconds long.`;
    }
    total += clip.duration;
  }
  if (total > 45) return 'Shorten or remove clips to keep the total reference video duration at or below 45 seconds.';
}

/** Shared by the node and the API so invalid requests never reach the paid queue. */
export function buildReferenceVideoInput(body: Record<string, unknown>) {
  const model = REFERENCE_VIDEO_MODELS.find(option => option.id === body.model);
  if (!model) throw new Error('Unknown reference-to-video model.');
  const draft = validateSeedanceDraft(model.id, body.draft);
  const prompt = body.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Enter a prompt.');
  const aspectRatio = body.aspectRatio ?? model.defaultAspectRatio;
  const resolution = draft ? '480p' : body.videoResolution ?? model.defaultResolution;
  const duration = body.referenceDuration ?? model.defaultDuration;
  if (typeof aspectRatio !== 'string' || !model.aspectRatios.includes(aspectRatio)) {
    throw new Error(`${model.name} does not support that aspect ratio.`);
  }
  if (typeof resolution !== 'string' || !model.resolutions.includes(resolution)) {
    throw new Error(`${model.name} does not support that resolution.`);
  }
  if (!referenceDurationOptions(model).includes(duration as number | 'auto')) {
    throw new Error(`${model.name} duration must be one of: ${referenceDurationOptions(model).map(value => value === 'auto' ? 'Auto' : `${value}s`).join(', ')}.`);
  }
  if (body.generateAudio !== undefined && typeof body.generateAudio !== 'boolean') {
    throw new Error('Generate audio must be a boolean.');
  }
  function readUrls(value: unknown, limit: number, kind: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(url => typeof url !== 'string' || !url.trim())) {
      throw new Error(`Provide valid ${kind} reference URLs.`);
    }
    if (value.length > limit) throw new Error(limit === 0
      ? `${model!.name} accepts image references only. Disconnect video references to generate.`
      : `${model!.name} accepts up to ${limit} ${kind} references.`);
    return value;
  }
  const imageUrls = readUrls(body.referenceImageUrls, model.maxImages, 'image');
  const videoUrls = readUrls(body.referenceVideoUrls, model.maxVideos, 'video');
  if (!imageUrls.length && !videoUrls.length) throw new Error(model.maxVideos === 0
    ? 'Connect at least one image reference.' : 'Connect at least one image or video reference.');
  if (imageUrls.length + videoUrls.length > model.maxReferences) {
    throw new Error(`${model.name} accepts up to ${model.maxReferences} references in total.`);
  }
  const hdr = validateVideoHdr(model.id, resolution, body.hdr);
  const compiledPrompt = compileReferenceVideoPrompt(prompt, model.id, imageUrls, videoUrls);
  if (model.maxPromptLength && compiledPrompt.length > model.maxPromptLength) {
    throw new Error(`${model.name} prompts must be at most ${model.maxPromptLength.toLocaleString('en-US')} characters.`);
  }
  const input: Record<string, unknown> = {
    ...(draft ? { draft: true } : {}),
    ...(hdr ? { hdr: true } : {}),
    prompt: compiledPrompt,
    aspect_ratio: aspectRatio,
    resolution,
    duration: duration === 'auto' ? (model.autoDuration === 'null' ? null : 'auto')
      : model.durationSuffix ? `${duration}${model.durationSuffix}`
        : model.autoDuration === 'auto' ? String(duration) : duration,
    [model.imageParam]: imageUrls,
    ...(model.videoParam ? { [model.videoParam]: videoUrls } : {}),
    ...(model.audioParam ? { [model.audioParam]: body.generateAudio ?? true } : {}),
    ...(model.id === 'seedance-2-5' || model.id === 'seedance-2-6' ? { task: 'reference' } : {}),
    ...(model.id === 'minimax-h3-max' ? { prompt_expansion_mode: 'balanced' } : {}),
  };
  return { endpoint: model.endpoint, input };
}

/** The arrays and the prompt share modality-specific positions; URLs remain real media inputs. */
export function compileReferenceVideoPrompt(prompt: string, model: string, imageUrls: string[], videoUrls: string[]) {
  return prompt.replace(/(?<![\w])@(image|video)(\d+)(?![\w])/g, (_token, kind: string, number: string) => {
    const index = Number(number) - 1;
    const urls = kind === 'image' ? imageUrls : videoUrls;
    if (!Number.isInteger(index) || index < 0 || !urls[index]) {
      throw new Error(`@${kind}${number} has no connected ${kind}. Connect it or remove the tag.`);
    }
    const modality = kind === 'image' ? 'Image' : 'Video';
    return model.startsWith('seedance') || model === 'kling-4' ? `@${modality}${index + 1}` : `${modality} ${index + 1}`;
  });
}
