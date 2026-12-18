import { z } from 'zod';
import { MODELS } from '@/lib/api/models';
import { REFERENCE_VIDEO_MODELS, referenceDurationOptions } from '@/lib/api/referenceVideo';
import { getVideoGenerationSettings } from '@/lib/videoGenerationSettings';

// Keep the executable catalog narrower than the list of models supported by saved canvases.
const imageModels = ['nano-banana-3', 'nano-banana-2-1', 'nano-banana-2', 'nano-banana-pro', 'seedream-5', 'qwen-image-3'] as const;
const referenceModels = ['seedance-2-5', 'seedance-2'] as const;
const videoModels = ['kling-3-pro', ...referenceModels] as const;

export const MCP_RUN_MODELS = {
  image: imageModels.map(id => ({
    id, name: MODELS[id].name, aspect_ratios: MODELS[id].supportedAspectRatios,
    resolutions: MODELS[id].supportedResolutions, max_images_including_source: MODELS[id].maxReferenceImages,
  })),
  video: videoModels.map(id => {
    const options = getVideoGenerationSettings({ model: id });
    return { id, duration_seconds: options.durations, resolutions: options.resolutions };
  }),
  reference_video: referenceModels.map(id => {
    const model = REFERENCE_VIDEO_MODELS.find(option => option.id === id)!;
    return {
      id, duration_seconds: referenceDurationOptions(model), resolutions: model.resolutions,
      aspect_ratios: model.aspectRatios, max_images: model.maxImages, max_videos: model.maxVideos,
      max_references: model.maxReferences, prompt_hint: model.referenceHint, clip_requirements: model.videoHint,
    };
  }),
  max_variants: 4,
};

const source = z.object({
  flow_id: z.string().uuid(),
  node_id: z.string().min(1).max(120),
  media_type: z.enum(['image', 'video']),
  index: z.number().int().min(0).max(3).optional(),
}).strict();

const mediaFields = {
  asset_id: z.string().uuid().optional().describe('An owned completed generation ID from get_context or get_job.'),
  source: source.optional().describe('An uploaded or generated asset on a flow you own, returned by get_flow.'),
  upload_id: z.string().uuid().optional().describe('A verified file returned by upload_media.'),
};

function sourceCount(value: { asset_id?: string; source?: unknown; upload_id?: string }) {
  return [value.asset_id, value.source, value.upload_id].filter(Boolean).length;
}
export const MediaReferenceSchema = z.object(mediaFields).strict().refine(value => sourceCount(value) === 1, {
  message: 'Choose exactly one of asset_id, source, or upload_id.',
});
export type MediaReference = z.infer<typeof MediaReferenceSchema>;
const imageReference = MediaReferenceSchema.refine(value => !value.source || value.source.media_type === 'image', 'An image reference is required.');
const videoReference = MediaReferenceSchema.refine(value => !value.source || value.source.media_type === 'video', 'A video reference is required.');

const common = {
  request_id: z.string().uuid().describe('A new UUID for this operation. Reuse it when retrying the same operation; never change it to recover an uncertain submission.'),
  flow_id: z.string().uuid(),
  ...mediaFields,
  variant_count: z.number().int().min(1).max(MCP_RUN_MODELS.max_variants).optional().describe('Each variant is a separate paid job. Defaults to one.'),
  label: z.string().trim().min(1).max(120).optional(),
};

export const ProcessImageInputSchema = z.object({
  ...common,
  operation: z.enum(['generate', 'edit', 'remove_background', 'upscale']),
  model: z.enum(imageModels).optional().describe('For generate/edit. Default nano-banana-3. See get_context for model limits.'),
  reference_images: z.array(imageReference).min(1).max(13).optional().describe('Edit only. Additional images in order after the primary source, e.g. a real package photo after a scene.'),
  review_before_save: z.boolean().optional().describe('Hold the output for Claude to inspect before adding it to the gallery or canvas.'),
  qa_reference_images: z.array(imageReference).min(1).max(8).optional().describe('High-resolution product references for review only. Not sent to the generation model. Implies review_before_save.'),
  prompt: z.string().trim().min(3).max(10_000).optional(),
  aspect_ratio: z.enum(['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3', '21:9', '4:1', '1:4', '8:1', '1:8']).default('1:1'),
  resolution: z.enum(['1K', '2K', '4K', '8K']).default('1K'),
  scale_factor: z.union([z.literal(2), z.literal(4)]).default(2),
}).strict().superRefine((input, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (input.operation === 'generate') {
    if (sourceCount(input)) issue('Use edit for an existing image.');
  } else if (sourceCount(input) !== 1) issue('Choose exactly one source image using asset_id, source, or upload_id.');
  if (input.source && input.source.media_type !== 'image') issue('The source must be an image.');
  if (input.qa_reference_images && input.review_before_save === false) issue('QA references require review_before_save.');
  if (input.operation !== 'edit' && input.reference_images) issue('Use edit with a primary source and additional reference_images.');
  if (input.operation === 'generate' || input.operation === 'edit') {
    if (!input.prompt) issue('A prompt is required.');
    const model = MODELS[input.model ?? 'nano-banana-3'];
    if (!model.supportedAspectRatios.includes(input.aspect_ratio)) issue(`Unsupported aspect ratio for ${model.name}.`);
    if (!model.supportedResolutions.includes(input.resolution)) issue(`Unsupported resolution for ${model.name}.`);
    if (input.operation === 'edit' && 1 + (input.reference_images?.length ?? 0) > (model.maxReferenceImages ?? 1)) {
      issue(`${model.name} accepts up to ${model.maxReferenceImages} images including the primary source.`);
    }
  } else if (input.model) issue('Model selection is only available for image generation and editing.');
});

export const ProcessVideoInputSchema = z.object({
  ...common,
  operation: z.enum(['generate', 'reference', 'upscale', 'outpaint']),
  model: z.enum(videoModels).optional().describe('generate uses a start image and defaults to kling-3-pro. reference uses Seedance and defaults to seedance-2-5.'),
  reference_images: z.array(imageReference).min(1).max(30).optional().describe('For reference only. Refer to images as @Image1, @Image2, etc. in array order.'),
  reference_videos: z.array(videoReference).min(1).max(10).optional().describe('For reference only. Refer to clips as @Video1, @Video2, etc. in array order.'),
  video_resolution: z.enum(['480p', '720p', '1080p', '4k']).optional().describe('For generate/reference only. Defaults to 720p for Seedance and 1080p for Kling.'),
  generate_audio: z.boolean().optional().describe('For generate/reference only. Defaults to false.'),
  prompt: z.string().trim().min(3).max(10_000).optional(),
  aspect_ratio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'auto']).default('16:9').describe('Target ratio for reference and outpaint. Image-to-video generation inherits the source image ratio; upscale preserves the source video ratio.'),
  duration_seconds: z.number().int().min(3).max(30).default(5).describe('Duration for generate/reference. See get_context for model-specific options.'),
  scale_factor: z.union([z.literal(2), z.literal(3), z.literal(4)]).default(2),
  source_duration_seconds: z.number().positive().max(60).optional().describe('Actual source video duration, required for outpaint.'),
  source_width: z.number().int().positive().max(8192).optional(),
  source_height: z.number().int().positive().max(8192).optional(),
}).strict().superRefine((input, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (input.operation === 'reference') {
    if (sourceCount(input)) issue('For reference, provide reference_images and/or reference_videos without a primary source.');
    const images = input.reference_images?.length ?? 0;
    const videos = input.reference_videos?.length ?? 0;
    if (!images && !videos) issue('Provide at least one reference image or clip.');
    const model = MCP_RUN_MODELS.reference_video.find(option => option.id === (input.model ?? 'seedance-2-5'));
    if (!model) issue('Use seedance-2 or seedance-2-5 for reference video.');
    else {
      if (images > model.max_images || videos > model.max_videos || images + videos > model.max_references) {
        issue(`${model.id} accepts up to ${model.max_images} images and ${model.max_videos} clips.`);
      }
      if (!model.duration_seconds.includes(input.duration_seconds)) issue('Unsupported reference video duration for this model.');
      if (input.video_resolution && !model.resolutions.includes(input.video_resolution)) issue('Unsupported reference video resolution for this model.');
    }
  } else {
    if (sourceCount(input) !== 1) issue('Choose exactly one of asset_id, source, or upload_id.');
    if (input.reference_images || input.reference_videos) issue('Use the reference operation for reference images and clips.');
    const kind = input.operation === 'generate' ? 'image' : 'video';
    if (input.source && input.source.media_type !== kind) issue(`The source must be ${kind}.`);
    if (input.operation === 'generate') {
      const model = MCP_RUN_MODELS.video.find(option => option.id === (input.model ?? 'kling-3-pro'))!;
      if (!MODELS[model.id].supportedAspectRatios.includes(input.aspect_ratio)) issue('Unsupported aspect ratio for this video model. Omit aspect_ratio to inherit the start frame ratio.');
      if (!model.duration_seconds.includes(input.duration_seconds)) issue('Unsupported image-to-video duration for this model.');
      if (input.video_resolution && !model.resolutions.includes(input.video_resolution)) issue('Unsupported image-to-video resolution for this model.');
    } else if (input.model || input.video_resolution || input.generate_audio !== undefined) {
      issue('Model, video_resolution, and generate_audio are only available for generate and reference.');
    }
  }
  if (['generate', 'reference'].includes(input.operation) && !input.prompt) issue('A motion prompt is required.');
  if (input.operation === 'outpaint' && !['16:9', '9:16', '1:1'].includes(input.aspect_ratio)) issue('Outpaint supports 16:9, 9:16, or 1:1.');
  if (input.operation === 'outpaint' && (!input.source_duration_seconds || !input.source_width || !input.source_height)) {
    ctx.addIssue({ code: 'custom', message: 'Source duration, width and height are required for video outpaint.' });
  }
});

export const GetJobInputSchema = z.object({ job_id: z.string().uuid() }).strict();
export type ProcessImageInput = z.infer<typeof ProcessImageInputSchema>;
export type ProcessVideoInput = z.infer<typeof ProcessVideoInputSchema>;
