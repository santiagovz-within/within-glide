import 'server-only';

import { FlowClientError } from '@/lib/flowClients';
import { getProviderImagePolicy } from '@/lib/providerImagePolicies';
import { prepareProviderImage } from '@/lib/providerImages';

const SINGLE_IMAGES = ['image_url', 'start_image_url', 'end_image_url', 'first_frame_url', 'last_frame_url', 'start_frame_url', 'end_frame_url', 'mask_url'] as const;
const IMAGE_ARRAYS = ['image_urls', 'reference_image_urls'] as const;
const DEFAULT_MAX_REQUEST_IMAGES = 32;
type ImageField = { field: string; policyField: string; source: string; replace: (url: string) => void };

/** Only declared image fields are transformed. Video/audio URLs, prompts, output
 * sizes, reference ordering, and the caller's saved original input stay intact. */
export async function prepareFalImageInput(userId: string, endpoint: string, input: Record<string, unknown>) {
  const prepared = { ...input };
  const images: ImageField[] = [];
  const add = (field: string, value: unknown, replace: (url: string) => void, policyField = field) => {
    if (typeof value !== 'string' || !value.trim()) throw new FlowClientError(`Provide a valid ${field.replaceAll('_', ' ')}.`);
    images.push({ field, policyField, source: value, replace });
  };
  let maxRequestImages = DEFAULT_MAX_REQUEST_IMAGES;
  const checkCount = (field: string, count: number) => {
    const maximum = getProviderImagePolicy(endpoint, field, input)?.maxImages;
    if (maximum !== undefined) maxRequestImages = Math.max(maxRequestImages, maximum);
    if (maximum !== undefined && count > maximum) throw new FlowClientError(`This model accepts up to ${maximum} reference images.`);
  };
  for (const field of SINGLE_IMAGES) {
    if (input[field] !== undefined && input[field] !== null) add(field, input[field], url => { prepared[field] = url; });
  }
  for (const field of IMAGE_ARRAYS) {
    if (input[field] === undefined) continue;
    if (!Array.isArray(input[field])) throw new FlowClientError(`Provide a valid ${field.replaceAll('_', ' ')} list.`);
    const values = [...input[field]];
    checkCount(field, values.length);
    prepared[field] = values;
    values.forEach((value, index) => add(field, value, url => { values[index] = url; }, `${field}.${index}`));
  }
  if (input.image_style_references !== undefined) {
    if (!Array.isArray(input.image_style_references)) throw new FlowClientError('Provide a valid style reference list.');
    checkCount('image_style_references', input.image_style_references.length);
    const references = input.image_style_references.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FlowClientError('Provide a valid style reference.');
      return { ...value } as Record<string, unknown>;
    });
    prepared.image_style_references = references;
    references.forEach(reference => add('image_style_references', reference.image_url, url => { reference.image_url = url; }));
  }
  if (images.length > maxRequestImages) throw new FlowClientError(`Use no more than ${maxRequestImages} input images per request.`);
  if (!images.length) return input;

  let base: { width: number; height: number } | undefined;
  let mask: { width: number; height: number } | undefined;
  // Sequential preparation bounds decoded-image memory and shares cached copies
  // across output batches. The asset helper also serializes concurrent requests.
  for (const image of images) {
    const policy = getProviderImagePolicy(endpoint, image.policyField, input);
    if (!policy) throw new FlowClientError('This model does not support that image input.');
    const asset = await prepareProviderImage(userId, image.source, policy);
    image.replace(asset.url);
    if (image.field === 'mask_url') mask = asset;
    else if (!base && (image.field === 'image_url' || image.field === 'image_urls')) base = asset;
  }
  if (mask && (!base || mask.width !== base.width || mask.height !== base.height)) {
    throw new FlowClientError('The mask and source image must have identical oriented dimensions.');
  }
  return prepared;
}
