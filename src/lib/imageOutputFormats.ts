/** Application formats; transparent PNG maps to two provider parameters. */
export type ImageOutputFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'transparent-png' | 'svg';
export const NANO_BANANA_SVG_ENDPOINT = 'google/nano-banana-3/svg-layering';
const LABELS: Record<ImageOutputFormat, string> = {
  png: 'PNG', jpeg: 'JPG', gif: 'GIF', webp: 'WebP', 'transparent-png': 'Transparent PNG', svg: 'SVG',
};
export function imageOutputFormats(model: string): ImageOutputFormat[] {
  if (model === 'muse-image-2-0') return ['png', 'jpeg', 'webp'];
  if (model === 'nano-banana-3') return ['png', 'jpeg', 'webp', 'transparent-png', 'svg'];
  if (model === 'gpt-image-2-6') return ['png', 'jpeg', 'gif'];
  return ['png'];
}
export const imageFormatLabel = (format: ImageOutputFormat) => LABELS[format];
export function imageFormatFromLabel(label: string): ImageOutputFormat {
  return (Object.keys(LABELS) as ImageOutputFormat[]).find(format => LABELS[format] === label) ?? 'png';
}
export function normalizeImageFormat(model: string, format?: string): ImageOutputFormat {
  return imageOutputFormats(model).find(value => value === format) ?? 'png';
}
export function nanoBananaOutput(format: unknown = 'png'): Record<string, string> {
  if (!imageOutputFormats('nano-banana-3').includes(format as ImageOutputFormat)) {
    throw new Error('Nano Banana 3 output format must be PNG, JPG, WebP, Transparent PNG, or SVG.');
  }
  if (format === 'svg') return {};
  if (format === 'transparent-png') return { output_format: 'png', background: 'transparent' };
  return { output_format: format as string };
}
