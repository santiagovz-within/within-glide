import type { ModelConfig, PromptReferenceStyle } from '@/types';
import { LEGACY_SEEDANCE_DRAFT_COMPLETE_ENDPOINT, SEEDANCE_DRAFT_COMPLETE_ENDPOINT } from '@/lib/seedanceDraft';
import type { FalPricingRule } from '@/lib/falPricing';
import { DEFAULT_PROMPT_REFERENCE } from '@/lib/promptTags';
import { HAPPY_WAN_PRIME_PRICING, REFERENCE_VIDEO_MODELS, SEEDANCE_26_PRICING } from './referenceVideo';
import { LAYERIZE_ENDPOINT, LEGACY_LAYERIZE_ENDPOINT } from '@/lib/layerize';
import { NANO_BANANA_SVG_ENDPOINT } from '@/lib/imageOutputFormats';

// Google Gemini image generation model IDs — keyed by our internal model ID
export const GOOGLE_IMAGE_MODELS: Record<string, string> = {};

export const FAL_MODELS = {
  'nano-banana-3': {
    endpoint: 'google/nano-banana-3',
    editEndpoint: 'google/nano-banana-3/edit',
    usesAspectRatio: true,
    supportsResolution: true,
    editImageParam: 'image_urls',
    // Keep the same application reference limit as the other Nano Banana models.
    maxReferenceImages: 14,
    // Fal token rates + Google's published Nano Banana 3 output token counts,
    // checked 2026-12-08. Reference inputs use an approximate 1K token budget;
    // variable output text/thinking/search costs are excluded from estimates.
    // https://fal.ai/models/google/nano-banana-3
    // https://aistudio.google.com/docs/pricing#gemini-nano-banana-3
    pricing: {
      kind: 'image-tokens', inputUsdPerMillion: 1.764, outputUsdPerMillion: 35.294,
      outputTokens: { '1K': 1120, '2K': 1680, '4K': 3780, '8K': 11340 }, referenceImageTokens: 1120,
    },
    type: 'image' as const,
  },
  'nano-banana-2-1': {
    endpoint: 'google/nano-banana-2.1',
    editEndpoint: 'google/nano-banana-2.1/edit',
    usesAspectRatio: true,
    supportsResolution: true,
    editImageParam: 'image_urls',
    // Fal endpoint pricing, checked 2026-10-10. Estimate excludes unpredictable
    // thinking/search tokens; actual billing still comes from Fal.
    // https://fal.ai/models/google/nano-banana-2.1/edit
    pricing: {
      kind: 'image-tokens', inputUsdPerMillion: 1.764, outputUsdPerMillion: 35.294,
      outputTokens: { '1K': 1120, '2K': 1680, '4K': 3780 }, referenceImageTokens: 1120,
    },
    type: 'image' as const,
  },
  'nano-banana-2': {
    endpoint: 'fal-ai/nano-banana-2',
    editEndpoint: 'fal-ai/nano-banana-2/edit',
    usesAspectRatio: true,
    supportsResolution: true,
    editImageParam: 'image_urls',
    pricing: { kind: 'image-resolution', resolutionMultipliers: { '1K': 1, '2K': 1.5, '4K': 2 } },
    type: 'image' as const,
  },
  'nano-banana-pro': {
    endpoint: 'fal-ai/nano-banana-pro',
    editEndpoint: 'fal-ai/nano-banana-pro/edit',
    usesAspectRatio: true,
    supportsResolution: true,
    editImageParam: 'image_urls',
    pricing: { kind: 'image-resolution', resolutionMultipliers: { '1K': 1, '2K': 1, '4K': 2 } },
    type: 'image' as const,
  },
  'gpt-image-2-5': {
    endpoint: 'openai/gpt-image-2.5/sunburst/text-to-image',
    editEndpoint: 'openai/gpt-image-2.5/sunburst/edit',
    editImageParam: 'image_urls',
    hasOwnQuality: true,
    maxReferenceImages: 16,
    // Token-based billing depends on prompt, references, and output quality.
    // Use actual Fal billing; a fixed per-resolution estimate is not available.
    pricing: undefined,
    type: 'image' as const,
  },
  'gpt-image-2-6': {
    endpoint: 'openai/gpt-image-2.6/sunburst/text-to-image',
    editEndpoint: 'openai/gpt-image-2.6/sunburst/edit',
    editImageParam: 'image_urls',
    hasOwnQuality: true,
    maxReferenceImages: 16,
    // Token-based billing depends on prompt, references, and output quality.
    // Use actual Fal billing; a fixed per-resolution estimate is not available.
    pricing: undefined,
    type: 'image' as const,
  },
  'muse-image-2-0': {
    endpoint: 'meta/muse-image-2',
    editEndpoint: 'meta/muse-image-2/edit',
    editImageParam: 'image_urls',
    maxReferenceImages: 10,
    usesImageSize: true,
    imageSizeMultiple: 16,
    // https://fal.ai/models/meta/muse-image-2/edit/api
    pricing: { kind: 'fixed', estimatedUnitPriceUsd: 0.01 },
    type: 'image' as const,
  },
  'seedream-5': {
    // Keep the saved model ID: this entry now displays its full Pro name.
    endpoint: 'bytedance/seedream/v5/pro/text-to-image',
    editEndpoint: 'bytedance/seedream/v5/pro/edit',
    editImageParam: 'image_urls',
    usesImageSize: true,
    maxReferenceImages: 10,
    // Pro schema/pricing checked 2026-11-11. Published pricing is tentative;
    // use it only as an estimate fallback when live Fal pricing is unavailable.
    pricing: {
      kind: 'custom-image-size',
      minPixels: 921_600,
      maxPixels: 4_624_220,
      tierThresholdPixels: 1536 * 1536,
      tierMultiplier: 2,
      estimatedUnitPriceUsd: 0.0675,
    },
    type: 'image' as const,
  },
  'qwen-image-3': {
    endpoint: 'alibaba/qwen-image-3/text-to-image',
    editEndpoint: 'alibaba/qwen-image-3/edit',
    editImageParam: 'image_urls',
    usesImageSize: true,
    maxReferenceImages: 3,
    // Qwen accepts custom sizes whose total pixels fall between 512² and
    // 2048² (its 2048×2048 ceiling). Fal bills $0.04/image at 1K and
    // $0.075/image at 2K (above 2.25 MP); the pricing API reports the 1K rate.
    pricing: {
      kind: 'custom-image-size',
      minPixels: 512 * 512,
      maxPixels: 2048 * 2048,
      tierThresholdPixels: 1500 * 1500,
      tierMultiplier: 0.075 / 0.04,
    },
    type: 'image' as const,
  },
  'gpt-image-2': {
    endpoint: 'openai/gpt-image-2',
    editEndpoint: 'openai/gpt-image-2/edit',
    editImageParam: 'image_urls',
    hasOwnQuality: true,
    pricing: { kind: 'image-resolution', resolutionMultipliers: { '1K': 1, '2K': 1.53, '4K': 2.77 } },
    type: 'image' as const,
  },
  'krea-2-large': {
    endpoint: 'krea/v2/large/text-to-image',
    usesAspectRatio: true,
    // Krea has no image-to-image mode: a connected image only steers the
    // style through `image_style_references`, so there is no edit endpoint.
    styleReferenceParam: 'image_style_references',
    styleReferenceShape: 'weighted' as const,
    maxReferenceImages: 1,
    // Fal charges $0.060 per image, or $0.065 when a style reference is sent.
    pricing: { kind: 'fixed', referenceMultiplier: 0.065 / 0.06 },
    type: 'image' as const,
  },
  'recraft-v4': {
    endpoint: 'fal-ai/recraft/v4/pro/text-to-image',
    // Recraft has no image-to-image mode either; connected images become
    // style references, which live on a separate endpoint taking plain URLs.
    styleReferenceEndpoint: 'recraft/v4/style/pro/text-to-image',
    styleReferenceParam: 'image_urls',
    styleReferenceShape: 'urls' as const,
    usesImageSize: true,
    maxReferenceImages: 10,
    // Fal charges $0.25/image on the pro endpoint. The style endpoint is
    // $0.10/image plus $0.005 per request to build a style from the references.
    pricing: { kind: 'fixed', referenceMultiplier: 0.105 / 0.1 },
    type: 'image' as const,
  },
  'flux-2-pro': {
    endpoint: 'fal-ai/flux-pro/v1.1-ultra',
    usesAspectRatio: true,
    pricing: { kind: 'fixed' },
    type: 'image' as const,
  },
  'kling-4': {
    endpoint: 'kling/v4/text-to-video',
    imageToVideoEndpoint: 'kling/v4/image-to-video',
    // Published rates checked 2026-11-11: https://fal.ai/models/kling/v4/text-to-video
    pricing: { kind: 'video-seconds-rates', resolutionRatesUsd: { '720p': 0.157, '1080p': 0.235 } },
    type: 'video' as const,
  },
  'flux-3': {
    endpoint: 'blackforestlabs/flux-3/text-to-video',
    imageToVideoEndpoint: 'blackforestlabs/flux-3/image-to-video',
    pricing: { kind: 'video-seconds', resolutionMultipliers: { '720p': 1, '1080p': 29 / 17 } },
    type: 'video' as const,
  },
  'minimax-h3': {
    endpoint: 'minimax/h3/text-to-video',
    imageToVideoEndpoint: 'minimax/h3/image-to-video',
    pricing: { kind: 'video-seconds', resolutionMultipliers: { '768P': 8 / 13, '2K': 1 } },
    type: 'video' as const,
  },
  'minimax-h3-max': {
    endpoint: 'minimax/h3-max/text-to-video',
    imageToVideoEndpoint: 'minimax/h3-max/image-to-video',
    pricing: { kind: 'video-seconds', resolutionMultipliers: { '480P': 5 / 8, '768P': 1 } },
    type: 'video' as const,
  },
  'wan-3-prime': {
    endpoint: 'alibaba/wan-3.0-prime/text-to-video',
    imageToVideoEndpoint: 'alibaba/wan-3.0-prime/image-to-video',
    // Fal charges $0.14/s at 720p and $0.28/s at 1080p; the pricing API is
    // assumed to report the default 1080p rate.
    pricing: { kind: 'video-seconds', resolutionMultipliers: { '720p': 0.14 / 0.28, '1080p': 1 } },
    type: 'video' as const,
  },
  'happy-wan-prime': {
    endpoint: 'alibaba/happy-wan/prime/text-to-video',
    imageToVideoEndpoint: 'alibaba/happy-wan/prime/image-to-video',
    pricing: HAPPY_WAN_PRIME_PRICING,
    type: 'video' as const,
  },
  'seedance-2': {
    endpoint: 'bytedance/seedance-2.0/us/text-to-video',
    imageToVideoEndpoint: 'bytedance/seedance-2.0/us/image-to-video',
    // Fal bills Seedance per 1000 video tokens ($0.014 at 480p/720p, $0.0154 at 1080p, $0.008 at 4K).
    pricing: { kind: 'video-tokens', fps: 24, tokensPerUnit: 1000, resolutionRateMultipliers: { '720p': 1, '1080p': 0.0154 / 0.014, '4k': 0.008 / 0.014 } },
    type: 'video' as const,
  },
  'veo-3-1': {
    endpoint: 'fal-ai/veo3.1',
    imageToVideoEndpoint: 'fal-ai/veo3.1/image-to-video',
    // Standard-tier rates: https://fal.ai/models/fal-ai/veo3.1 (2026-11-25).
    pricing: {
      kind: 'video-seconds-rates',
      resolutionRatesUsd: { '720p': 0.20, '1080p': 0.20, '4k': 0.40 },
      audioResolutionRatesUsd: { '720p': 0.40, '1080p': 0.40, '4k': 0.60 },
    },
    type: 'video' as const,
  },
  'seedance-2-6': {
    endpoint: 'bytedance/seedance-2.6/text-to-video',
    imageToVideoEndpoint: 'bytedance/seedance-2.6/image-to-video',
    pricing: SEEDANCE_26_PRICING,
    type: 'video' as const,
  },
  'seedance-2-6-flash': {
    endpoint: 'bytedance/seedance-2.6/flash/text-to-video',
    imageToVideoEndpoint: 'bytedance/seedance-2.6/flash/image-to-video',
    // https://fal.ai/models/bytedance/seedance-2.6/flash/text-to-video/api
    pricing: {
      kind: 'seedance-reference', fps: 24, tokensPerUnit: 1000, estimatedUnitPriceUsd: 0.0094,
      resolutionRateMultipliers: { '720p': 1, '1080p': 0.0084 / 0.0094 },
    },
    type: 'video' as const,
  },
  'seedance-2-5': {
    endpoint: 'bytedance/seedance-2.5/us/text-to-video',
    imageToVideoEndpoint: 'bytedance/seedance-2.5/us/image-to-video',
    // Fal bills Seedance per 1000 video tokens ($0.0214 at 480p/720p, $0.0234 at
    // 1080p, $0.0094 at 4K). Scale the pricing API base rate by resolution.
    // Source: https://fal.ai/models/bytedance/seedance-2.5/us/text-to-video (2026-12-11).
    pricing: { kind: 'seedance-reference', fps: 24, tokensPerUnit: 1000, resolutionRateMultipliers: { '480p': 1, '720p': 1, '1080p': 0.0234 / 0.0214, '4k': 0.0094 / 0.0214 } },
    type: 'video' as const,
  },
  'seedance-2-mini': {
    // Retained for saved generation details/pricing only; not selectable or submittable.
    endpoint: 'bytedance/seedance-2.0/mini/text-to-video',
    imageToVideoEndpoint: 'bytedance/seedance-2.0/mini/image-to-video',
    // Fal bills Seedance Mini per 1000 video tokens ($0.007 at 480p/720p).
    pricing: { kind: 'video-tokens', fps: 24, tokensPerUnit: 1000 },
    type: 'video' as const,
  },
  'seedvr2': {
    endpoint: 'fal-ai/seedvr/upscale/image',
    scaleParam: 'upscale_factor',
    scaleOptions: [2, 4, 8, 10],
    pricing: { kind: 'output-megapixels' },
    type: 'upscale' as const,
  },
  'seedvr2-seamless': {
    endpoint: 'fal-ai/seedvr/upscale/image/seamless',
    scaleParam: 'upscale_factor',
    scaleOptions: [2, 4, 8, 10],
    pricing: { kind: 'output-megapixels' },
    type: 'upscale' as const,
  },
  'topaz': {
    endpoint: 'fal-ai/topaz/upscale/image',
    scaleParam: 'upscale_factor',
    scaleOptions: [2, 4],
    pricing: { kind: 'topaz-image' },
    type: 'upscale' as const,
  },
  'topaz-precision': {
    endpoint: 'topaz/upscale/image/precision',
    scaleParam: 'upscale_factor',
    scaleOptions: [2, 4],
    // Topaz sub-model, sent as the endpoint's `model` field.
    variantParam: 'model',
    variantLabel: 'Topaz model',
    variants: ['Standard V2', 'High Fidelity V3', 'High Fidelity V2', 'Low Resolution V2', 'CGI', 'Text Refine'],
    defaultVariant: 'Standard V2',
    // Fal bills $0.08 per started 24 MP of output for every precision model.
    pricing: { kind: 'started-megapixels', megapixelsPerUnit: 24 },
    type: 'upscale' as const,
  },
  'topaz-generative': {
    endpoint: 'topaz/upscale/image/generative',
    scaleParam: 'upscale_factor',
    scaleOptions: [2, 4],
    variantParam: 'model',
    variantLabel: 'Topaz model',
    variants: ['Wonder 3.5', 'Wonder 3', 'Wonder 2', 'Wonder', 'Recover 3', 'Standard MAX', 'Redefine', 'Recovery V2', 'Recovery'],
    defaultVariant: 'Wonder 3',
    // Fal bills $0.08 per started 8 MP of output with Wonder 3 / 3.5 and per
    // started 4 MP with every other generative model.
    pricing: {
      kind: 'started-megapixels',
      megapixelsPerUnit: 4,
      variantMegapixelsPerUnit: { 'Wonder 3.5': 8, 'Wonder 3': 8 },
    },
    type: 'upscale' as const,
  },
  'ideogram-remove-bg': {
    endpoint: 'fal-ai/ideogram/remove-background',
    pricing: { kind: 'fixed' },
    type: 'remove-bg' as const,
  },
} as const;

/** Fal endpoints used by nodes that do not expose a selectable model. */
export const FAL_NODE_ENDPOINTS = {
  seedanceDraftComplete: {
    endpoint: SEEDANCE_DRAFT_COMPLETE_ENDPOINT,
    // Base rate is 1080p. https://fal.ai/models/bytedance/seedance-2.5/us/draft/complete
    pricing: {
      kind: 'seedance-reference', fps: 24, tokensPerUnit: 1000,
      resolutionRateMultipliers: { '1080p': 1, '4k': 0.0094 / 0.0234 },
      referenceVideoRateMultipliers: { '1080p': 0.0140 / 0.0234, '4k': 0.0058 / 0.0094 },
    },
  },
  imageOutpaint: {
    endpoint: 'fal-ai/flux-2-pro/outpaint',
    pricing: { kind: 'flux-outpaint' },
  },
  videoOutpaint: {
    endpoint: 'fal-ai/ltx-2.3-quality/outpaint',
    pricing: { kind: 'video-frame-megapixels' },
  },
  // Published reframe rates checked 2026-11-24 on each endpoint's Fal page.
  videoReframeLtx25: {
    endpoint: 'lightricks/ltx-2.5/reframe',
    pricing: { kind: 'video-seconds-rates', resolutionRatesUsd: { '720p': 0.10, '1080p': 0.20 } },
  },
  videoReframeLuma: {
    endpoint: 'luma/agent/ray/v3.2/reframe',
    pricing: { kind: 'video-seconds-rates', resolutionRatesUsd: { '540p': 0.06, '720p': 0.12, '1080p': 0.36 }, roundSecondsUp: true },
  },
  videoReframeMinimax: {
    endpoint: 'minimax/h3-max/reframe-video',
    // Fal publishes a 5s example but no overlap-window formula for longer clips.
    pricing: { kind: 'video-seconds-rates', resolutionRatesUsd: { '480p': 0.05, '768p': 0.08, '1080p': 0.16 }, maxEstimateDuration: 5 },
  },
  videoUpscale: {
    endpoint: 'fal-ai/topaz/upscale/video',
    pricing: { kind: 'topaz-video' },
  },
} as const;

export function getFalPricingRule(endpoint: string): FalPricingRule | undefined {
  if (endpoint === LEGACY_SEEDANCE_DRAFT_COMPLETE_ENDPOINT) return FAL_NODE_ENDPOINTS.seedanceDraftComplete.pricing;
  const referenceModel = REFERENCE_VIDEO_MODELS.find(model => model.endpoint === endpoint);
  if (referenceModel) return referenceModel.pricing;

  for (const config of Object.values(FAL_MODELS)) {
    if (
      config.endpoint === endpoint
      || ('editEndpoint' in config && config.editEndpoint === endpoint)
      || ('styleReferenceEndpoint' in config && config.styleReferenceEndpoint === endpoint)
      || ('imageToVideoEndpoint' in config && config.imageToVideoEndpoint === endpoint)
    ) {
      return config.pricing as FalPricingRule;
    }
  }

  return Object.values(FAL_NODE_ENDPOINTS)
    .find(config => config.endpoint === endpoint)?.pricing as FalPricingRule | undefined;
}

export interface UpscaleVariantConfig {
  /** Fal input field that receives the selected variant. */
  param: string;
  /** Label shown above the variant dropdown. */
  label: string;
  options: readonly string[];
  defaultOption: string;
}

/** Sub-model choices (e.g. Topaz "Standard V2") for upscale models that expose them. */
export function getUpscaleVariantConfig(modelId: string): UpscaleVariantConfig | undefined {
  const config = FAL_MODELS[modelId as keyof typeof FAL_MODELS];
  if (!config || !('variants' in config)) return undefined;
  return {
    param: config.variantParam,
    label: config.variantLabel,
    options: config.variants,
    defaultOption: config.defaultVariant,
  };
}

/**
 * Resolves the variant to send for an upscale model: the requested one when
 * valid, the model's default when none is set, and `null` for an invalid
 * request. Models without variants resolve to `undefined`.
 */
export function resolveUpscaleVariant(modelId: string, requested?: string): string | null | undefined {
  const variantConfig = getUpscaleVariantConfig(modelId);
  if (!variantConfig) return undefined;
  if (requested === undefined || requested === '') return variantConfig.defaultOption;
  return variantConfig.options.includes(requested) ? requested : null;
}

export function getFalPricingEndpointIds(): string[] {
  // Layer counts are model-selected, so price actual billable units without
  // presenting a fixed pre-generation estimate for Layerize.
  const endpoints = new Set<string>([LEGACY_SEEDANCE_DRAFT_COMPLETE_ENDPOINT, 'fal-ai/elevenlabs/music', 'sonilo/v1.1/text-to-music', LAYERIZE_ENDPOINT, LEGACY_LAYERIZE_ENDPOINT, NANO_BANANA_SVG_ENDPOINT, ...REFERENCE_VIDEO_MODELS.map(model => model.endpoint)]);
  for (const config of Object.values(FAL_MODELS)) {
    endpoints.add(config.endpoint);
    if ('editEndpoint' in config) endpoints.add(config.editEndpoint);
    if ('styleReferenceEndpoint' in config) endpoints.add(config.styleReferenceEndpoint);
    if ('imageToVideoEndpoint' in config) endpoints.add(config.imageToVideoEndpoint);
  }
  for (const config of Object.values(FAL_NODE_ENDPOINTS)) endpoints.add(config.endpoint);
  return [...endpoints];
}

export const MODELS: Record<string, ModelConfig> = {
  'higgsfield-soul-2': {
    id: 'higgsfield-soul-2',
    name: 'Higgsfield Soul 2',
    provider: 'higgsfield',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
    supportedResolutions: ['2K', '1.5K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    maxReferenceImages: 1,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 30,
    promptReference: { kind: 'plain', template: 'the reference image' },
  },
  'nano-banana-3': {
    id: 'nano-banana-3',
    name: 'Nano Banana 3',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3', '21:9', '4:1', '1:4', '8:1', '1:8'],
    supportedResolutions: ['1K', '2K', '4K', '8K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 30,
    maxReferenceImages: 14,
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'nano-banana-2-1': {
    id: 'nano-banana-2-1',
    name: 'Nano Banana 2.1',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3'],
    supportedResolutions: ['1K', '2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 8,
    maxReferenceImages: 14,
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'nano-banana-2': {
    id: 'nano-banana-2',
    name: 'Nano Banana 2',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3'],
    supportedResolutions: ['1K', '2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 8,
    maxReferenceImages: 14,
    // No documented way to address a specific input image; use plain language.
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'nano-banana-pro': {
    id: 'nano-banana-pro',
    name: 'Nano Banana Pro',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
    supportedResolutions: ['1K', '2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 12,
    maxReferenceImages: 14,
    // No documented way to address a specific input image; use plain language.
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'gpt-image-2-5': {
    id: 'gpt-image-2-5',
    name: 'GPT Image 2.5',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3'],
    supportedResolutions: ['1K', '2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 30,
    maxReferenceImages: 16,
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'gpt-image-2-6': {
    id: 'gpt-image-2-6',
    name: 'GPT Image 2.6',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3'],
    supportedResolutions: ['1K', '2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 30,
    maxReferenceImages: 16,
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'muse-image-2-0': {
    id: 'muse-image-2-0',
    name: 'Muse Image 2.0',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3', '21:9', '4:1', '1:4'],
    supportedResolutions: ['1K', '2K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 8,
    maxReferenceImages: FAL_MODELS['muse-image-2-0'].maxReferenceImages,
    promptReference: { kind: 'native', template: '@Image{n}' },
  },
  'seedream-5': {
    id: 'seedream-5',
    name: 'Seedream 5 Pro',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '21:9'],
    supportedResolutions: ['1K', '2K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 20,
    maxReferenceImages: 10,
    // fal's own Seedream edit example addresses inputs as "Figure 1", "Figure 2".
    promptReference: { kind: 'plain', template: 'Figure {n}' },
  },
  'qwen-image-3': {
    id: 'qwen-image-3',
    name: 'Qwen Image 3.0',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '21:9'],
    supportedResolutions: ['1K', '2K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: true,
    estimatedTimeSeconds: 15,
    maxReferenceImages: 3,
    // Documented by fal: "Order matters: reference as 'image 1', 'image 2', 'image 3' in prompt."
    promptReference: { kind: 'plain', template: 'image {n}' },
  },
  'gpt-image-2': {
    id: 'gpt-image-2',
    name: 'GPT Image 2',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
    supportedResolutions: ['1K', '2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 15,
    maxReferenceImages: 16,
    // No documented way to address a specific input image; use plain language.
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'krea-2-large': {
    id: 'krea-2-large',
    name: 'Krea 2 Large',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:2', '2:3', '4:5', '2.35:1'],
    supportedResolutions: ['1K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 10,
    maxReferenceImages: 1,
    // Connected images are style references only; plain language is the best available.
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'recraft-v4': {
    id: 'recraft-v4',
    name: 'Recraft V4',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '21:9'],
    supportedResolutions: ['1K', '2K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 15,
    maxReferenceImages: 10,
    // Connected images are style references only; plain language is the best available.
    promptReference: { kind: 'plain', template: 'the {ordinal} image attached' },
  },
  'flux-2-pro': {
    id: 'flux-2-pro',
    name: 'Flux 2 Pro',
    provider: 'fal',
    type: 'image',
    supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '21:9'],
    supportedResolutions: ['2K'],
    maxBatchSize: 1,
    supportsImageInput: false,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 15,
  },
  'kling-4': {
    id: 'kling-4',
    name: 'Kling v4',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '9:16', '1:1', '21:9'],
    supportedResolutions: ['1080p', '720p'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 120,
  },
  'flux-3': {
    id: 'flux-3',
    name: 'FLUX.3',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '21:9', '2:1', '4:3', '1:1', '3:4', '9:16'],
    supportedResolutions: ['720p', '1080p'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 120,
  },
  'minimax-h3': {
    id: 'minimax-h3',
    name: 'MiniMax H3',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '21:9', '4:3', '1:1', '3:4', '9:16'],
    supportedResolutions: ['2K', '768P'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 120,
  },
  'minimax-h3-max': {
    id: 'minimax-h3-max',
    name: 'MiniMax H3 Max',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '21:9', '4:3', '1:1', '3:4', '9:16'],
    supportedResolutions: ['768P', '480P'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 10,
  },
  'wan-3-prime': {
    id: 'wan-3-prime',
    name: 'Wan 3.0 Prime',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    supportedResolutions: ['720p', '1080p'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 120,
  },
  'happy-wan-prime': {
    id: 'happy-wan-prime',
    name: 'Happy Wan Prime',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    supportedResolutions: ['480p', '720p', '1080p', '4k'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 120,
  },
  'seedance-2': {
    id: 'seedance-2',
    name: 'Seedance 2.0',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    supportedResolutions: ['720p', '1080p', '4k'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 90,
  },
  'veo-3-1': {
    id: 'veo-3-1',
    name: 'Google Veo 3.1',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '9:16'],
    supportedResolutions: ['720p', '1080p', '4k'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: true,
    estimatedTimeSeconds: 120,
  },
  'seedance-2-6': {
    id: 'seedance-2-6',
    name: 'Seedance 2.6',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    supportedResolutions: ['720p', '1080p', '4k'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 90,
  },
  'seedance-2-6-flash': {
    id: 'seedance-2-6-flash',
    name: 'Seedance 2.6 Flash',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    supportedResolutions: ['720p', '1080p'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 60,
  },
  'seedance-2-5': {
    id: 'seedance-2-5',
    name: 'Seedance 2.5',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    supportedResolutions: ['720p', '1080p', '4k'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 90,
  },
  'seedance-2-mini': {
    id: 'seedance-2-mini',
    name: 'Seedance 2.0 Mini',
    provider: 'fal',
    type: 'video',
    supportedAspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    supportedResolutions: ['720p'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 60,
  },
  'seedvr2': {
    id: 'seedvr2',
    name: 'SeedVR2',
    provider: 'fal',
    type: 'upscale',
    supportedAspectRatios: [],
    supportedResolutions: ['2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 30,
  },
  'seedvr2-seamless': {
    id: 'seedvr2-seamless',
    name: 'SeedVR2 Seamless',
    provider: 'fal',
    type: 'upscale',
    supportedAspectRatios: [],
    supportedResolutions: ['2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 30,
  },
  'topaz': {
    id: 'topaz',
    name: 'Topaz',
    provider: 'fal',
    type: 'upscale',
    supportedAspectRatios: [],
    supportedResolutions: ['2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 20,
  },
  'topaz-precision': {
    id: 'topaz-precision',
    name: 'Topaz Precision',
    provider: 'fal',
    type: 'upscale',
    supportedAspectRatios: [],
    supportedResolutions: ['2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 20,
  },
  'topaz-generative': {
    id: 'topaz-generative',
    name: 'Topaz Generative',
    provider: 'fal',
    type: 'upscale',
    supportedAspectRatios: [],
    supportedResolutions: ['2K', '4K'],
    maxBatchSize: 1,
    supportsImageInput: true,
    supportsNegativePrompt: false,
    estimatedTimeSeconds: 40,
  },
};

export const IMAGE_MODELS = [
  MODELS['gpt-image-2-6'],
  MODELS['nano-banana-3'],
  MODELS['nano-banana-2-1'],
  MODELS['muse-image-2-0'],
  MODELS['seedream-5'],
  MODELS['higgsfield-soul-2'],
  MODELS['nano-banana-2'],
  MODELS['nano-banana-pro'],
  MODELS['gpt-image-2'],
  MODELS['qwen-image-3'],
  MODELS['recraft-v4'],
  MODELS['krea-2-large'],
  MODELS['flux-2-pro'],
];
export const DEFAULT_VIDEO_MODEL_ID = 'happy-wan-prime';
export const VIDEO_MODELS = [
  MODELS[DEFAULT_VIDEO_MODEL_ID],
  MODELS['seedance-2-6'],
  MODELS['seedance-2-5'],
  MODELS['seedance-2'],
  MODELS['seedance-2-6-flash'],
  MODELS['wan-3-prime'],
  MODELS['veo-3-1'],
  MODELS['kling-4'],
  MODELS['minimax-h3-max'],
  MODELS['flux-3'],
  MODELS['minimax-h3'],
];
export const CHAT_VIDEO_MODELS = VIDEO_MODELS;
export const UPSCALE_MODELS = Object.values(MODELS).filter(m => m.type === 'upscale');

export function isSeedance26(model: string) {
  return model === 'seedance-2-6' || model === 'seedance-2-6-flash';
}

export function isWanPrime(model: string) {
  return model === 'wan-3-prime' || model === 'happy-wan-prime';
}

/** Shared by canvas and Image & Video so both honor the registered provider. */
export function getGenerationEndpoint(modelId: string): string {
  const provider = MODELS[modelId]?.provider;
  if (provider === 'higgsfield') return '/api/higgsfield/generate';
  if (provider === 'google') return '/api/google/generate';
  return '/api/fal/generate';
}

/** Models whose connected images steer style only (no image-to-image). */
export function usesStyleReferences(modelId: string): boolean {
  const falConfig = FAL_MODELS[modelId as keyof typeof FAL_MODELS];
  return !!falConfig && 'styleReferenceParam' in falConfig;
}

/** Whether the image node renders per-image `ref_N` slots for this model. */
export function supportsMultipleImageReferences(modelId: string): boolean {
  const model = MODELS[modelId];
  const falConfig = FAL_MODELS[modelId as keyof typeof FAL_MODELS];

  return model?.provider === 'google' || model?.provider === 'higgsfield' || usesStyleReferences(modelId) || (
    !!falConfig &&
    'editImageParam' in falConfig &&
    falConfig.editImageParam === 'image_urls'
  );
}

/**
 * How "@imageN" prompt chips are written for this model when a request is
 * sent. Video models are intentionally absent for now: the endpoints we call
 * (image-to-video with start/end frames) have no reference syntax. Seedance's
 * reference-to-video ("@Image{n}") and Kling elements ("@Element{n}") belong
 * here as `kind: 'native'` entries once those modes exist.
 */
export function getPromptReferenceStyle(modelId: string): PromptReferenceStyle {
  return MODELS[modelId]?.promptReference ?? DEFAULT_PROMPT_REFERENCE;
}

export function getImageReferenceLimit(modelId: string): number {
  if (!supportsMultipleImageReferences(modelId)) return 1;
  return MODELS[modelId]?.maxReferenceImages ?? 14;
}

export function getModel(id: string): ModelConfig | undefined {
  return MODELS[id];
}

export function getDefaultImageModel(): ModelConfig {
  return MODELS['nano-banana-3'];
}

export function getDefaultVideoModel(): ModelConfig {
  return MODELS[DEFAULT_VIDEO_MODEL_ID];
}
