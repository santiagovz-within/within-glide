import { getGptImage26Size, gptImage26Output } from '@/lib/gptImage26';
import type { ProcessImageInput } from './mediaSchemas';

export function buildMcpGptImage26Input(input: ProcessImageInput, images: string[]): Record<string, unknown> {
  const output = gptImage26Output(input.output_format);
  const imageSize = getGptImage26Size(input.aspect_ratio, input.resolution, output.output_format);
  if (!imageSize) throw new Error('Invalid GPT Image 2.6 aspect ratio or resolution.');
  return {
    prompt: input.prompt,
    image_size: imageSize,
    quality: input.quality ?? 'high',
    ...output,
    ...(images.length ? { image_urls: images } : {}),
  };
}
