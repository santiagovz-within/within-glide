export interface FalEndpointPrice {
  endpointId: string;
  unitPrice: number;
  unit: string;
  currency: string;
}

export type FalPricingRule =
  | {
      kind: 'fixed';
      estimatedUnitPriceUsd?: number;
      /** Rate multiplier applied when at least one reference image is sent. */
      referenceMultiplier?: number;
    }
  | { kind: 'image-resolution'; resolutionMultipliers: Record<string, number> }
  | {
      kind: 'image-tokens';
      inputUsdPerMillion: number;
      outputUsdPerMillion: number;
      outputTokens: Record<string, number>;
      referenceImageTokens: number;
    }
  | ({
      /**
       * Image models that take a custom `image_size` (Seedream, Qwen). The UI
       * tiers are scaled into the endpoint's pixel range and Fal bills
       * `tierMultiplier` times the base rate above `tierThresholdPixels`.
       */
      kind: 'custom-image-size';
      tierThresholdPixels: number;
      tierMultiplier: number;
      /** Published estimate fallback; completed-job billing still uses Fal. */
      estimatedUnitPriceUsd?: number;
    } & CustomImageSizeBounds)
  | { kind: 'output-megapixels' }
  | { kind: 'topaz-image' }
  | {
      /**
       * Billed per started block of output megapixels (Topaz Precision and
       * Generative). `variantMegapixelsPerUnit` overrides the block size for
       * specific sub-models (e.g. Wonder 3 bills per 8 MP instead of 4 MP).
       */
      kind: 'started-megapixels';
      megapixelsPerUnit: number;
      variantMegapixelsPerUnit?: Record<string, number>;
    }
  | { kind: 'flux-outpaint' }
  | {
      kind: 'video-seconds';
      resolutionMultipliers?: Record<string, number>;
    }
  | {
      /** Published USD rates when the pricing API base tier is ambiguous. */
      kind: 'video-seconds-rates';
      resolutionRatesUsd: Record<string, number>;
      /** Rates with generated audio enabled (the provider default). */
      audioResolutionRatesUsd?: Record<string, number>;
      /** HDR output rates. Input clips retain their standard rates. */
      hdrResolutionRatesUsd?: Record<string, number>;
      /** Separate per-second charge for input clips, based on output resolution. */
      inputVideoRatesUsd?: Record<string, number>;
      /** Single rate for combined input and output seconds when clips are supplied. */
      referenceVideoRatesUsd?: Record<string, number>;
      minimumOutputDurationMultiplier?: number;
      roundSecondsUp?: boolean;
      /** Omit an estimate beyond the verified billing window. */
      maxEstimateDuration?: number;
    }
  | {
      /**
       * Token-billed video (Seedance). Fal counts
       * `width * height * duration * fps / 1024` tokens and prices them per
       * `tokensPerUnit`; the pricing API's unit price is for the base
       * resolution, so `resolutionRateMultipliers` scales the per-token rate
       * (not the pixel count, which the dimensions already capture).
       */
      kind: 'video-tokens';
      fps: number;
      tokensPerUnit: number;
      resolutionRateMultipliers?: Record<string, number>;
    }
  | { kind: 'video-frame-megapixels' }
  | {
      kind: 'seedance-reference';
      estimatedUnitPriceUsd?: number;
      /** Resolution-specific video reference discount; defaults to 0.6. */
      referenceVideoRateMultipliers?: Record<string, number>;
      fps: number;
      tokensPerUnit: number;
      resolutionRateMultipliers: Record<string, number>;
    }
  | {
      kind: 'video-reference-tokens';
      resolutionMultipliers: Record<string, number>;
      includedReferenceTokens: number;
      referenceTokenRateMultiplier: number;
      /** Published 24 fps, 16:9 reference examples, indexed by clip seconds. */
      referenceVideoTokens: Record<string, Record<number, number>>;
    }
  | { kind: 'topaz-video' };

export interface FalMediaMetadata {
  width: number;
  height: number;
  duration?: number;
}

export interface FalCostEstimateInput {
  endpoint: string;
  prompt?: string;
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
  generateAudio?: boolean;
  hdr?: boolean;
  outputCount?: number;
  /** Reference/style images attached to the request, when the rate depends on it. */
  referenceImageCount?: number;
  /** Null entries mean reference metadata is still loading or unavailable. */
  referenceImages?: Array<FalMediaMetadata | null>;
  referenceVideos?: Array<FalMediaMetadata | null>;
  scaleFactor?: number;
  /** Sub-model selected for endpoints that expose one (e.g. Topaz "Wonder 3"). */
  modelVariant?: string;
  targetFps?: number | null;
  fps?: number;
  frameCount?: number;
  inputMedia?: FalMediaMetadata;
  outputWidth?: number;
  outputHeight?: number;
}

export interface CustomImageSizeBounds {
  /** Smallest total pixel count the endpoint accepts. */
  minPixels: number;
  /** Largest total pixel count the endpoint accepts. */
  maxPixels: number;
}

const IMAGE_SIZE_MULTIPLE = 8;

function positive(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function parseAspectRatio(aspectRatio = '1:1'): number | null {
  const [width, height] = aspectRatio.split(':').map(Number);
  if (!positive(width) || !positive(height)) return null;
  return width / height;
}

export function getTieredImageSize(
  aspectRatio = '1:1',
  resolution = '1K',
  multiple = 1,
): FalMediaMetadata | null {
  const ratio = parseAspectRatio(aspectRatio);
  if (!ratio) return null;
  const baseSize = resolution.toUpperCase() === '4K'
    ? 3840
    : resolution.toUpperCase() === '2K'
      ? 2048
      : 1024;

  const round = (size: number) => Math.round(size / multiple) * multiple;
  return ratio >= 1
    ? { width: baseSize, height: round(baseSize / ratio) }
    : { width: round(baseSize * ratio), height: baseSize };
}

/**
 * Custom `image_size` for endpoints that accept arbitrary dimensions within a
 * total-pixel range. Preserves the shared UI tiers and aspect ratio while
 * scaling the pixel count into `bounds`, rounded to multiples of 8.
 */
export function getCustomImageSize(
  aspectRatio: string | undefined,
  resolution: string | undefined,
  bounds: CustomImageSizeBounds,
): FalMediaMetadata | null {
  const nominal = getTieredImageSize(aspectRatio, resolution);
  if (!nominal) return null;
  const nominalPixels = nominal.width * nominal.height;
  const targetPixels = Math.min(bounds.maxPixels, Math.max(bounds.minPixels, nominalPixels));
  const scale = Math.sqrt(targetPixels / nominalPixels);
  const roundDimension = nominalPixels < bounds.minPixels
    ? Math.ceil
    : nominalPixels > bounds.maxPixels
      ? Math.floor
      : Math.round;

  return {
    width: roundDimension((nominal.width * scale) / IMAGE_SIZE_MULTIPLE) * IMAGE_SIZE_MULTIPLE,
    height: roundDimension((nominal.height * scale) / IMAGE_SIZE_MULTIPLE) * IMAGE_SIZE_MULTIPLE,
  };
}

export function getVideoDimensions(
  aspectRatio = '16:9',
  resolution = '720p',
): FalMediaMetadata | null {
  const ratio = parseAspectRatio(aspectRatio);
  if (!ratio) return null;
  const normalizedResolution = resolution.toLowerCase();
  const baseHeight = normalizedResolution === '1080p'
    ? 1080
    : normalizedResolution === '4k'
      ? 2160
      : normalizedResolution === '2k'
        ? 1440
        : normalizedResolution === '768p'
          ? 768
          : 720;
  return { width: Math.round(baseHeight * ratio), height: baseHeight };
}

function megapixels(width: number, height: number): number {
  return width * height / 1_000_000;
}

/** Seedance preserves roughly the same pixel area across aspect ratios. */
function getSeedanceReferenceDimensions(aspectRatio = 'auto', resolution = '720p'): FalMediaMetadata | null {
  // Source: https://fal.ai/models/bytedance/seedance-2.5/reference-to-video
  const sizes: Record<string, [number, number]> = resolution === '480p'
    ? { '21:9': [992, 432], '16:9': [864, 496], '4:3': [752, 560], '1:1': [640, 640], '3:4': [560, 752], '9:16': [496, 864] }
    : { '21:9': [1470, 630], '16:9': [1280, 720], '4:3': [1112, 834], '1:1': [960, 960], '3:4': [834, 1112], '9:16': [720, 1280] };
  // Auto's eventual ratio is model-selected; use the standard 16:9 area for estimates.
  const size = sizes[aspectRatio === 'auto' ? '16:9' : aspectRatio];
  if (!size) return null;
  const scale = resolution === '1080p' ? 1.5 : resolution === '4k' ? 3 : 1;
  return { width: Math.round(size[0] * scale), height: Math.round(size[1] * scale) };
}

function referenceVideoDuration(videos: FalCostEstimateInput['referenceVideos']): number | null {
  let duration = 0;
  for (const video of videos ?? []) {
    if (!positive(video?.duration)) return null;
    duration += video.duration;
  }
  return duration;
}

function getOutputDimensions(input: FalCostEstimateInput): FalMediaMetadata | null {
  if (positive(input.outputWidth) && positive(input.outputHeight)) {
    return { width: input.outputWidth, height: input.outputHeight };
  }
  if (!input.inputMedia || !positive(input.scaleFactor)) return null;
  return {
    width: input.inputMedia.width * input.scaleFactor,
    height: input.inputMedia.height * input.scaleFactor,
  };
}

function topazImageMultiplier(outputMegapixels: number): number {
  if (outputMegapixels <= 24) return 1;
  if (outputMegapixels <= 48) return 2;
  if (outputMegapixels <= 96) return 4;

  // Fal publishes $0.32 at 96 MP and up to $1.36 at 512 MP. Interpolate
  // between those documented anchors for the non-tier values the UI allows.
  return Math.min(17, 4 + (outputMegapixels - 96) * (13 / (512 - 96)));
}

function topazVideoResolutionMultiplier(width: number, height: number): number {
  const shortEdge = Math.min(width, height);
  if (shortEdge <= 720) return 1;
  if (shortEdge <= 1080) return 2;
  return 8;
}

export function estimateFalCost(
  price: FalEndpointPrice | undefined,
  rule: FalPricingRule | undefined,
  input: FalCostEstimateInput,
): number | null {
  if (!rule) return null;
  const outputCount = positive(input.outputCount) ? input.outputCount : 1;
  if (rule.kind === 'video-seconds-rates') {
    if (!positive(input.duration) || (rule.maxEstimateDuration && input.duration > rule.maxEstimateDuration)) return null;
    const referenceDuration = referenceVideoDuration(input.referenceVideos);
    if (referenceDuration === null) return null;
    const resolution = input.resolution ?? '';
    const combineDurations = referenceDuration > 0 && !rule.inputVideoRatesUsd;
    const standardRates = input.generateAudio !== false && rule.audioResolutionRatesUsd
      ? rule.audioResolutionRatesUsd : rule.resolutionRatesUsd;
    const rates = combineDurations ? rule.referenceVideoRatesUsd
      : input.hdr ? rule.hdrResolutionRatesUsd : standardRates;
    const rate = rates?.[resolution];
    if (!positive(rate)) return null;
    const seconds = combineDurations
      ? Math.max(input.duration + referenceDuration, input.duration * (rule.minimumOutputDurationMultiplier ?? 1))
      : input.duration;
    let cost = (rule.roundSecondsUp ? Math.ceil(seconds) : seconds) * rate;
    if (referenceDuration > 0 && rule.inputVideoRatesUsd) {
      const inputRate = rule.inputVideoRatesUsd[resolution];
      if (!positive(inputRate)) return null;
      cost += referenceDuration * inputRate;
    }
    return cost * outputCount;
  }
  if (rule.kind === 'image-tokens') {
    const imageTokens = rule.outputTokens[input.resolution ?? '1K'];
    if (!positive(imageTokens)) return null;
    // Approximate prompt tokenization. Thinking/search usage is only known
    // after generation and is excluded, as in Fal's published examples.
    const promptTokens = input.prompt === undefined ? 100 : Math.ceil(input.prompt.length / 4);
    const referenceTokens = Math.max(0, input.referenceImageCount ?? 0) * rule.referenceImageTokens;
    return outputCount * ((promptTokens + referenceTokens) * rule.inputUsdPerMillion
      + imageTokens * rule.outputUsdPerMillion) / 1_000_000;
  }
  const unitPrice = price?.currency === 'USD' && positive(price.unitPrice)
    ? price.unitPrice
    : 'estimatedUnitPriceUsd' in rule ? rule.estimatedUnitPriceUsd : undefined;
  if (!positive(unitPrice)) return null;
  let billableUnits: number | null = null;

  switch (rule.kind) {
    case 'fixed': {
      const multiplier = rule.referenceMultiplier && positive(input.referenceImageCount)
        ? rule.referenceMultiplier
        : 1;
      billableUnits = outputCount * multiplier;
      break;
    }

    case 'image-resolution': {
      const multiplier = rule.resolutionMultipliers[input.resolution ?? ''];
      billableUnits = positive(multiplier) ? outputCount * multiplier : null;
      break;
    }

    case 'custom-image-size': {
      const dimensions = getCustomImageSize(input.aspectRatio, input.resolution, rule);
      if (!dimensions) break;
      const multiplier = dimensions.width * dimensions.height <= rule.tierThresholdPixels
        ? 1
        : rule.tierMultiplier;
      billableUnits = outputCount * multiplier;
      break;
    }

    case 'output-megapixels': {
      const dimensions = getOutputDimensions(input);
      if (!dimensions) break;
      billableUnits = outputCount * megapixels(dimensions.width, dimensions.height);
      break;
    }

    case 'topaz-image': {
      const dimensions = getOutputDimensions(input);
      if (!dimensions) break;
      billableUnits = outputCount * topazImageMultiplier(megapixels(dimensions.width, dimensions.height));
      break;
    }

    case 'started-megapixels': {
      const dimensions = getOutputDimensions(input);
      if (!dimensions) break;
      const megapixelsPerUnit = (input.modelVariant && rule.variantMegapixelsPerUnit?.[input.modelVariant])
        || rule.megapixelsPerUnit;
      if (!positive(megapixelsPerUnit)) break;
      billableUnits = outputCount * Math.ceil(megapixels(dimensions.width, dimensions.height) / megapixelsPerUnit);
      break;
    }

    case 'flux-outpaint': {
      if (!input.inputMedia) break;
      const dimensions = getOutputDimensions(input);
      if (!dimensions) break;
      billableUnits = outputCount * (
        Math.ceil(megapixels(input.inputMedia.width, input.inputMedia.height))
        + Math.ceil(megapixels(dimensions.width, dimensions.height))
      );
      break;
    }

    case 'video-seconds': {
      if (!positive(input.duration)) break;
      const resolutionMultiplier = rule.resolutionMultipliers
        ? rule.resolutionMultipliers[input.resolution ?? '']
        : 1;
      if (!positive(resolutionMultiplier)) break;
      billableUnits = input.duration * resolutionMultiplier * outputCount;
      break;
    }

    case 'video-tokens': {
      if (!positive(input.duration)) break;
      const dimensions = getVideoDimensions(input.aspectRatio, input.resolution);
      if (!dimensions) break;
      const rateMultiplier = rule.resolutionRateMultipliers
        ? rule.resolutionRateMultipliers[input.resolution ?? '']
        : 1;
      if (!positive(rateMultiplier)) break;
      const tokens = dimensions.width * dimensions.height * input.duration * rule.fps / 1024;
      billableUnits = (tokens / rule.tokensPerUnit) * rateMultiplier * outputCount;
      break;
    }

    case 'seedance-reference': {
      if (!positive(input.duration)) break;
      const dimensions = getSeedanceReferenceDimensions(input.aspectRatio, input.resolution);
      const referenceDuration = referenceVideoDuration(input.referenceVideos);
      const rateMultiplier = rule.resolutionRateMultipliers[input.resolution ?? ''];
      if (!dimensions || referenceDuration === null || !positive(rateMultiplier)) break;
      // Video references bill input + output seconds at the discounted token rate.
      const tokens = dimensions.width * dimensions.height * (input.duration + referenceDuration) * rule.fps / 1024;
      const referenceMultiplier = referenceDuration > 0
        ? rule.referenceVideoRateMultipliers?.[input.resolution ?? ''] ?? 0.6
        : 1;
      billableUnits = tokens / rule.tokensPerUnit * rateMultiplier * referenceMultiplier * outputCount;
      break;
    }

    case 'video-reference-tokens': {
      if (!positive(input.duration)) break;
      const resolutionMultiplier = rule.resolutionMultipliers[input.resolution ?? ''];
      const referenceDuration = referenceVideoDuration(input.referenceVideos);
      if (!positive(resolutionMultiplier) || referenceDuration === null) break;
      let imageTokens = 0;
      for (const image of input.referenceImages ?? []) {
        if (!image || !positive(image.width) || !positive(image.height)) return null;
        // MiniMax normalizes the short edge to 32 tokens: image size itself
        // does not change billing (both 1024² and 2048² cost 1,024 tokens).
        imageTokens += Math.ceil(32 * Math.max(image.width / image.height, image.height / image.width)) * 32;
      }
      const tokenExamples = rule.referenceVideoTokens[input.resolution ?? ''];
      if (referenceDuration > 0 && !tokenExamples) break;
      let videoTokens = 0;
      for (const video of input.referenceVideos ?? []) {
        if (!video || !positive(video.width) || !positive(video.height)) return null;
        const seconds = Math.min(video.duration!, input.duration);
        const samples = [[0, 0], ...Object.entries(tokenExamples).map(([seconds, tokens]) => [Number(seconds), tokens])]
          .sort((a, b) => a[0] - b[0]);
        const upperIndex = samples.findIndex(([duration]) => duration >= seconds);
        if (upperIndex < 1) return null;
        const [lowerSeconds, lowerTokens] = samples[upperIndex - 1];
        const [upperSeconds, upperTokens] = samples[upperIndex];
        // Interpolate Fal's 24 fps examples. Other frame rates and shapes
        // can differ; do not pretend that this is a measured token count.
        videoTokens += lowerTokens + (upperTokens - lowerTokens) * (seconds - lowerSeconds) / (upperSeconds - lowerSeconds);
      }
      const referenceTokens = imageTokens + videoTokens;
      billableUnits = (input.duration * resolutionMultiplier
        + Math.max(0, referenceTokens - rule.includedReferenceTokens) * rule.referenceTokenRateMultiplier) * outputCount;
      break;
    }

    case 'video-frame-megapixels': {
      const dimensions = positive(input.outputWidth) && positive(input.outputHeight)
        ? { width: input.outputWidth, height: input.outputHeight }
        : getVideoDimensions(input.aspectRatio, input.resolution);
      const frames = positive(input.frameCount)
        ? input.frameCount
        : positive(input.duration) && positive(input.fps)
          ? Math.round(input.duration * input.fps)
          : null;
      if (!dimensions || !frames) break;
      billableUnits = Math.ceil(megapixels(dimensions.width, dimensions.height) * frames) * outputCount;
      break;
    }

    case 'topaz-video': {
      if (!input.inputMedia || !positive(input.inputMedia.duration) || !positive(input.scaleFactor)) break;
      const outputWidth = input.inputMedia.width * input.scaleFactor;
      const outputHeight = input.inputMedia.height * input.scaleFactor;
      const fpsMultiplier = input.targetFps === 60 ? 2 : 1;
      billableUnits = input.inputMedia.duration
        * topazVideoResolutionMultiplier(outputWidth, outputHeight)
        * fpsMultiplier
        * outputCount;
      break;
    }
  }

  if (!positive(billableUnits)) return null;
  const cost = unitPrice * billableUnits;
  return positive(cost) ? cost : null;
}

export function formatFalCostEstimate(cost: number | null): string | null {
  if (!positive(cost)) return null;
  const digits = cost < 0.01 ? 3 : 2;
  return `~$${cost.toFixed(digits)}`;
}
