import { FAL_MODELS } from '@/lib/api/models';
import { getTieredImageSize } from '@/lib/falPricing';
import type { ProcessImageInput } from './mediaSchemas';

// Connected images guide the style of a new generation. Neither model edits a source image.
export function buildMcpStyleImageRequest(
  model: 'recraft-v4' | 'krea-2-large', input: ProcessImageInput, images: string[],
): { endpoint: string; input: Record<string, unknown> } {
  const config = FAL_MODELS[model];
  const request: Record<string, unknown> = { prompt: input.prompt };
  if ('usesImageSize' in config) {
    request.image_size = getTieredImageSize(input.aspect_ratio, input.resolution);
  } else {
    request.aspect_ratio = input.aspect_ratio;
  }
  if (images.length) {
    request[config.styleReferenceParam] = config.styleReferenceShape === 'weighted'
      ? images.map(image_url => ({ image_url, strength: 1 }))
      : images;
  }
  return {
    endpoint: images.length && 'styleReferenceEndpoint' in config ? config.styleReferenceEndpoint : config.endpoint,
    input: request,
  };
}
