import 'server-only';
import sharp from 'sharp';
import { uploadToGCS } from '@/lib/gcs';

export interface NanoBananaSvgResult {
  svg?: { url?: string };
  preview_image?: { url?: string; width?: number; height?: number };
}

/** Keep the editable file intact; all image consumers receive a raster preview. */
export async function saveNanoBananaSvg(result: NanoBananaSvgResult, userId: string, generationId: string) {
  if (!result.svg?.url) throw new Error('Nano Banana 3 returned no SVG file.');
  const response = await fetch(result.svg.url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Could not download the SVG (${response.status}).`);
  const svg = Buffer.from(await response.arrayBuffer());
  if (!/<svg(?:\s|>)/i.test(svg.toString('utf8'))) throw new Error('Nano Banana 3 returned an invalid SVG file.');
  const svgRef = await uploadToGCS(svg, `${userId}/${generationId}.svg`, 'image/svg+xml', {
    contentDisposition: 'attachment; filename="nano-banana-3.svg"',
  });
  let preview: Buffer;
  if (result.preview_image?.url) {
    const image = await fetch(result.preview_image.url, { signal: AbortSignal.timeout(60_000) });
    if (!image.ok) throw new Error(`Could not download the SVG preview (${image.status}).`);
    preview = Buffer.from(await image.arrayBuffer());
  } else {
    // FAL's preview is optional. Rasterize once for canvas connections and editing.
    preview = await sharp(svg, { limitInputPixels: 80_000_000 }).png().toBuffer();
  }
  const metadata = await sharp(preview, { limitInputPixels: 80_000_000 }).metadata();
  const png = await sharp(preview, { limitInputPixels: 80_000_000 }).png().toBuffer();
  return { svgRef, preview: png, width: metadata.width!, height: metadata.height! };
}
