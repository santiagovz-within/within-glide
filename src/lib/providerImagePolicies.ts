/** Provider input budgets are independent of original-upload and output sizes.
 * Limits without a published/observed provider cap are explicitly application
 * budgets; do not infer a provider limit from a UI upload setting. */
export type ProviderImageFormat = 'png' | 'jpeg' | 'webp';
export interface ProviderImagePolicy {
  id: string;
  version: 'v1';
  maxBytes: number;
  providerMaxBytes?: number;
  limitSource: 'documented' | 'observed' | 'application';
  formats: readonly ProviderImageFormat[];
  geometry: 'preserve' | 'resize';
  maxDimension?: number;
  minDimension?: number;
  maxPixels?: number;
  minPixels?: number;
  minAspectRatio?: number;
  maxAspectRatio?: number;
  alpha: 'preserve' | 'opaque' | 'png-opaque';
  binaryMask?: boolean;
  maxImages?: number;
}
const MiB = 1024 * 1024;
const general = (id: string, extra: Partial<ProviderImagePolicy> = {}): ProviderImagePolicy => ({
  id, version: 'v1', maxBytes: 8_000_000, limitSource: 'application',
  formats: ['jpeg', 'webp', 'png'], geometry: 'preserve', alpha: 'preserve', ...extra,
});

export const SAM_IMAGE_POLICY = general('sam-3-image', {
  maxBytes: 90 * MiB, providerMaxBytes: 100 * MiB, limitSource: 'observed',
});
// Google's binary-mask constraints require a lossless, aligned, opaque mask.
// https://docs.cloud.google.com/gemini/platform/models/capabilities/gemini-image-generation-limitations
export const BINARY_MASK_IMAGE_POLICY = general('binary-mask', {
  maxBytes: 8 * MiB, formats: ['png'], maxPixels: 2048 * 2048,
  alpha: 'opaque', binaryMask: true,
});
export const MASKED_BASE_IMAGE_POLICY = general('nano-banana-masked-base', {
  maxBytes: 2 * MiB, maxPixels: 2048 * 2048, alpha: 'opaque',
});
export const GOOGLE_ANALYSIS_IMAGE_POLICY = general('google-analysis', {
  maxBytes: 2 * MiB, geometry: 'resize', maxDimension: 1536,
});
export const GOOGLE_INLINE_IMAGE_POLICY = general('google-inline-image', { maxBytes: 2 * MiB });

const IMAGE_FIELDS = new Set([
  'image_url', 'image_urls', 'reference_image_urls', 'start_image_url', 'end_image_url',
  'first_frame_url', 'last_frame_url', 'start_frame_url', 'end_frame_url', 'image', 'image_style_references',
]);

/** `field` is a semantic image field (the caller walks nested style references).
 * Video/audio URLs deliberately receive no image policy. Pixel geometry stays
 * fixed unless the endpoint explicitly requires different dimensions. */
export function getProviderImagePolicy(
  endpoint: string,
  field = 'image_url',
  input: Record<string, unknown> = {},
): ProviderImagePolicy | undefined {
  const indexed = /^(.*)\.(\d+)$/.exec(field);
  const baseField = indexed?.[1] ?? field;
  if (baseField === 'mask_url') return /nano-banana/.test(endpoint) ? BINARY_MASK_IMAGE_POLICY : undefined;
  if (!IMAGE_FIELDS.has(baseField)) return undefined;
  if (endpoint === 'fal-ai/sam-3/image') return SAM_IMAGE_POLICY;
  if (endpoint === 'google-direct/gemini-3.7-flash' || endpoint === 'google-direct/image-to-prompt') return GOOGLE_ANALYSIS_IMAGE_POLICY;
  if (endpoint.startsWith('google-direct/')) return GOOGLE_INLINE_IMAGE_POLICY;
  if (input.mask_url && /nano-banana/.test(endpoint)) {
    if (baseField === 'image_url' || (baseField === 'image_urls' && indexed?.[2] === '0')) return MASKED_BASE_IMAGE_POLICY;
    return general('nano-banana-masked-reference', { maxImages: 14 });
  }

  if (endpoint.startsWith('alibaba/qwen-image-3/')) return general('qwen-image-3', {
    // https://fal.ai/models/alibaba/qwen-image-3/edit/api
    maxBytes: 9_000_000, providerMaxBytes: 10_000_000, limitSource: 'documented',
    geometry: 'resize', minDimension: 384, maxDimension: 2048, alpha: 'png-opaque', maxImages: 3,
  });
  if (endpoint.startsWith('alibaba/wan-3.0-prime/')) return general('wan-3-prime', {
    // Confirmed by production reference_image_urls file_too_large responses.
    maxBytes: 18_000_000, providerMaxBytes: 20_000_000, limitSource: 'observed', maxImages: 10,
  });
  if (endpoint.startsWith('alibaba/happy-wan/prime/')) return general('happy-wan-prime', {
    // https://fal.ai/models/alibaba/happy-wan/prime/reference-to-video/api
    maxImages: 50,
  });
  if (endpoint.startsWith('kling/v4/')) return general('kling-v4', {
    // https://fal.ai/models/kling/v4/image-to-video/api (OpenAPI)
    maxBytes: 27 * MiB, providerMaxBytes: 30 * MiB, limitSource: 'documented',
    minDimension: 300, minAspectRatio: .4, maxAspectRatio: 2.5, maxImages: 10,
  });
  if (endpoint.startsWith('bytedance/seedance-2.6/flash/')) return general('seedance-2.6-flash', {
    // https://fal.ai/models/bytedance/seedance-2.6/flash/image-to-video/api
    maxBytes: 27_000_000, providerMaxBytes: 30_000_000, limitSource: 'documented',
  });
  if (endpoint.startsWith('bytedance/seedance-2.6/')) return general('seedance-2.6', {
    // https://fal.ai/models/bytedance/seedance-2.6/reference-to-video/api
    maxBytes: 27_000_000, providerMaxBytes: 30_000_000, limitSource: 'documented', maxImages: 30,
  });
  if (endpoint.includes('seedance-2.5/')) return general('seedance-2.5', {
    // https://fal.ai/models/bytedance/seedance-2.5/us/reference-to-video/api
    maxBytes: 27_000_000, providerMaxBytes: 30_000_000, limitSource: 'documented', maxImages: 30,
  });
  if (endpoint.includes('seedance-2.0/')) return general('seedance-2.0', {
    maxBytes: 27_000_000, providerMaxBytes: 30_000_000, limitSource: 'documented', maxImages: 9,
  });
  if (endpoint === 'fal-ai/ideogram/remove-background') return general('ideogram-remove-background', {
    // https://fal.ai/models/fal-ai/ideogram/remove-background/api
    maxBytes: 9_000_000, providerMaxBytes: 10_000_000, limitSource: 'documented',
  });
  if (endpoint.includes('nano-banana')) return general('nano-banana-reference', { maxImages: 14 });
  if (endpoint.includes('gpt-image')) return general('gpt-image-reference', { maxImages: 16 });
  if (endpoint === 'meta/muse-image-2/edit') return general('muse-image-2', { maxImages: 10 });
  if (endpoint.includes('seedream')) return general('seedream-reference', { maxImages: 10 });
  if (endpoint.includes('veo3.1')) return general('veo-reference', { formats: ['jpeg', 'png'], maxImages: 3 });
  if (endpoint.startsWith('krea/')) return general('krea-style-reference', { maxImages: 1 });
  if (endpoint.includes('recraft/')) return general('recraft-style-reference', { maxImages: 10 });
  if (endpoint.includes('minimax/h3-max')) return general('minimax-h3-max-reference', { maxImages: 9 });
  // Includes layerize, outpaint, upscalers and older endpoints. Never silently
  // change their source dimensions: scale factors and coordinates depend on it.
  return general(`application-image:${endpoint}`);
}
