import { z } from 'zod';
import { MODELS, isSeedance26, isWanPrime, usesStyleReferences } from '@/lib/api/models';
import { HAPPY_WAN_PROMPT_LIMIT, REFERENCE_VIDEO_MODELS, referenceDurationOptions, supportsVideoHdr } from '@/lib/api/referenceVideo';
import { imageOutputFormats } from '@/lib/imageOutputFormats';
import { getVideoGenerationSettings } from '@/lib/videoGenerationSettings';

// Omitted models in existing process_video calls must stay independent of the UI dropdown.
export const DEFAULT_MCP_VIDEO_MODEL_ID = 'seedance-2';

// Keep the executable catalog narrower than the list of models supported by saved canvases.
const imageModels = ['nano-banana-3', 'nano-banana-2-1', 'nano-banana-2', 'nano-banana-pro', 'muse-image-2-0', 'seedream-5', 'qwen-image-3', 'gpt-image-2-6', 'recraft-v4', 'krea-2-large'] as const;
const referenceModels = ['seedance-2-5', 'seedance-2-6', 'seedance-2', 'kling-4', 'veo-3-1', 'wan-3-prime', 'happy-wan-prime', 'minimax-h3-max'] as const;
const videoModels = [...referenceModels, 'minimax-h3', 'seedance-2-6-flash'] as const;
const gptQualities = ['low', 'medium', 'high'] as const;

function defaultVideoAudio(model: string) {
  return model === 'veo-3-1' || isWanPrime(model) || isSeedance26(model);
}

function videoHdrOptions(model: string, resolutions: string[]) {
  const supported = resolutions.filter(resolution => supportsVideoHdr(model, resolution));
  return supported.length ? { supports_hdr: true, hdr_resolutions: supported, default_hdr: false } : {};
}

export const MCP_RUN_MODELS = {
  image: imageModels.map(id => ({
    id, name: MODELS[id].name, aspect_ratios: MODELS[id].supportedAspectRatios,
    resolutions: MODELS[id].supportedResolutions, max_images_including_source: MODELS[id].maxReferenceImages,
    supports_edit: !usesStyleReferences(id),
    ...(usesStyleReferences(id) ? { reference_mode: 'style', max_style_references: MODELS[id].maxReferenceImages } : {}),
    ...(id === 'gpt-image-2-6' ? { quality: gptQualities, default_quality: 'high' } : {}),
    ...(id === 'gpt-image-2-6' || id === 'muse-image-2-0' ? { output_formats: imageOutputFormats(id), default_output_format: 'png' } : {}),
    ...(id === 'muse-image-2-0' ? { prompt_hint: 'For edits, use @Image1 for the primary source and @Image2 onward for reference_images.' } : {}),
    ...(id === 'seedream-5' ? { prompt_hint: 'For edits, use Figure 1 for the primary source and Figure 2 onward for reference_images.' } : {}),
  })),
  video: videoModels.map(id => {
    const options = getVideoGenerationSettings({ model: id });
    const textToVideo = id !== 'seedance-2' && id !== 'seedance-2-5';
    return {
      id, name: options.model.name, duration_seconds: options.durations, resolutions: options.resolutions,
      aspect_ratios: options.model.supportedAspectRatios, default_duration_seconds: options.duration,
      default_resolution: id === 'kling-4' ? '1080p' : id.startsWith('seedance-') ? '720p' : options.resolution,
      default_aspect_ratio: '16:9', default_audio: defaultVideoAudio(id),
      supports_text_to_video: textToVideo, supports_end_frame: textToVideo && options.supportsEndFrame,
      supports_audio: options.supportsAudio,
      ...videoHdrOptions(id, options.resolutions),
      ...(options.supportsEndFrameOnly ? { supports_end_frame_only: true, start_frame_aspect_ratios: ['adaptive'] } : {}),
      ...(isSeedance26(id) ? { start_frame_aspect_ratios: ['auto'] } : {}),
      ...(id === 'veo-3-1' ? { supports_negative_prompt: true, start_frame_aspect_ratios: ['auto', ...options.model.supportedAspectRatios] } : {}),
    };
  }),
  reference_video: referenceModels.map(id => {
    const model = REFERENCE_VIDEO_MODELS.find(option => option.id === id)!;
    return {
      id, duration_seconds: referenceDurationOptions(model).filter(duration => typeof duration === 'number'), resolutions: model.resolutions,
      default_duration_seconds: model.defaultDuration, default_resolution: model.defaultResolution, supports_audio: !!model.audioParam,
      default_aspect_ratio: id.startsWith('seedance-') ? '16:9' : model.defaultAspectRatio,
      default_audio: defaultVideoAudio(id),
      ...videoHdrOptions(id, model.resolutions),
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
  model: z.enum(imageModels).optional().describe('For generate/edit. Use muse-image-2-0 for Muse Image 2.0 or seedream-5 for Seedream 5 Pro. Default nano-banana-3. See get_context for model limits.'),
  reference_images: z.array(imageReference).min(1).max(15).optional().describe('For edit, additional images after the primary source. For Recraft V4 and Krea 2 Large, use generate with style references only (up to 10 and 1 respectively), without a primary source.'),
  quality: z.enum(gptQualities).optional().describe('GPT Image 2.6 only. Defaults to high.'),
  output_format: z.enum(['png', 'jpeg', 'gif', 'webp']).optional().describe('Muse Image 2.0 accepts png, jpeg or webp. GPT Image 2.6 accepts png, jpeg or gif. Both default to png. GIF cannot be held for still-image review.'),
  review_before_save: z.boolean().optional().describe('Hold the output for Claude to inspect before adding it to the gallery or canvas.'),
  qa_reference_images: z.array(imageReference).min(1).max(8).optional().describe('High-resolution product references for review only. Not sent to the generation model. Implies review_before_save.'),
  prompt: z.string().trim().min(3).max(10_000).optional(),
  aspect_ratio: z.enum(['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3', '21:9', '4:1', '1:4', '8:1', '1:8', '2.35:1']).default('1:1'),
  resolution: z.enum(['1K', '2K', '4K', '8K']).default('1K'),
  scale_factor: z.union([z.literal(2), z.literal(4)]).default(2),
}).strict().superRefine((input, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  const style = usesStyleReferences(input.model ?? 'nano-banana-3');
  if (style && (input.operation !== 'generate' || sourceCount(input))) {
    issue('Use generate with optional reference_images for style. This model cannot edit a source image.');
  } else if (input.operation === 'generate') {
    if (sourceCount(input)) issue('Use edit for an existing image.');
  } else if (sourceCount(input) !== 1) issue('Choose exactly one source image using asset_id, source, or upload_id.');
  if (input.source && input.source.media_type !== 'image') issue('The source must be an image.');
  if (input.qa_reference_images && input.review_before_save === false) issue('QA references require review_before_save.');
  if (input.model !== 'gpt-image-2-6' && input.quality) issue('quality requires GPT Image 2.6.');
  if (input.output_format && !MCP_RUN_MODELS.image.find(model => model.id === input.model)?.output_formats?.includes(input.output_format)) {
    issue('Unsupported output_format for this image model. See get_context.run_models.image for options.');
  }
  if (input.output_format === 'gif' && (input.review_before_save || input.qa_reference_images)) issue('Review requires a still image. Choose png or jpeg.');
  if (!style && input.operation !== 'edit' && input.reference_images) issue('Use edit with a primary source and additional reference_images.');
  if (input.aspect_ratio === '2.35:1' && input.model !== 'krea-2-large') issue('Only Krea 2 Large supports 2.35:1.');
  if (input.operation === 'generate' || input.operation === 'edit') {
    if (!input.prompt) issue('A prompt is required.');
    const model = MODELS[input.model ?? 'nano-banana-3'];
    if (!model.supportedAspectRatios.includes(input.aspect_ratio)) issue(`Unsupported aspect ratio for ${model.name}.`);
    if (!model.supportedResolutions.includes(input.resolution)) issue(`Unsupported resolution for ${model.name}.`);
    if (style && (input.reference_images?.length ?? 0) > (model.maxReferenceImages ?? 0)) {
      issue(`${model.name} accepts up to ${model.maxReferenceImages} style reference(s).`);
    } else if (input.operation === 'edit' && 1 + (input.reference_images?.length ?? 0) > (model.maxReferenceImages ?? 1)) {
      issue(`${model.name} accepts up to ${model.maxReferenceImages} images including the primary source.`);
    }
  } else if (input.model) issue('Model selection is only available for image generation and editing.');
});

export const ProcessVideoInputSchema = z.object({
  ...common,
  operation: z.enum(['generate', 'reference', 'upscale', 'outpaint']),
  model: z.enum(videoModels).optional().describe(`For generate, the default model ${DEFAULT_MCP_VIDEO_MODEL_ID} requires a start image. For text alone use seedance-2-6, seedance-2-6-flash, kling-4, veo-3-1, wan-3-prime, happy-wan-prime, minimax-h3 or minimax-h3-max. reference defaults to seedance-2-5.`),
  end_frame: imageReference.optional().describe('For generate only. Happy Wan Prime accepts an end image alone or with a start image. Both Seedance 2.6 models, Kling 4, Wan 3 Prime and both MiniMax H3 models require a start image to use end_frame.'),
  negative_prompt: z.string().trim().max(20_000).optional().describe('Veo 3.1 generate only. Describe what to avoid.'),
  reference_images: z.array(imageReference).min(1).max(50).optional().describe('For reference only. Refer to images as @Image1, @Image2, etc. in array order.'),
  reference_videos: z.array(videoReference).min(1).max(10).optional().describe('For reference only. Refer to clips as @Video1, @Video2, etc. in array order.'),
  video_resolution: z.enum(['480p', '720p', '1080p', '4k', '480P', '768P', '1080P', '2K']).optional().describe('For generate/reference only. Use the exact case from get_context.run_models. MiniMax uses uppercase P.'),
  hdr: z.boolean().optional().describe('Enable HDR for Happy Wan Prime with video_resolution set to 4k. Available for generate and reference. Defaults to false. HDR costs more than standard 4K.'),
  generate_audio: z.boolean().optional().describe('Defaults to true for both Seedance 2.6 models, Veo and Wan, false for earlier Seedance models. Kling 4 and MiniMax have no audio toggle.'),
  prompt: z.string().trim().max(HAPPY_WAN_PROMPT_LIMIT).optional().describe('Optional for Kling 4 or either Seedance 2.6 model with a start frame, upscale and outpaint. Otherwise required. Happy Wan Prime accepts up to 25,000 characters, Veo 20,000 and other models 10,000.'),
  aspect_ratio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'auto', 'adaptive']).optional().describe('Defaults to 16:9, or adaptive for Wan and MiniMax reference jobs. With a start frame, the video inherits the source image ratio for both Seedance 2.6 models, Kling, Wan and MiniMax. Happy Wan Prime also follows a standalone end frame. Veo defaults to auto with a start frame.'),
  duration_seconds: z.number().int().min(2).max(45).optional().describe('Defaults to 8 seconds for Veo 3.1 and 5 otherwise. Happy Wan Prime supports 2–45 seconds. See get_context for model-specific options.'),
  scale_factor: z.union([z.literal(2), z.literal(3), z.literal(4)]).default(2),
  source_duration_seconds: z.number().positive().max(60).optional().describe('Actual source video duration, required for outpaint.'),
  source_width: z.number().int().positive().max(8192).optional(),
  source_height: z.number().int().positive().max(8192).optional(),
}).strict().overwrite(({ hdr, ...input }) => {
  // Preserve canonical defaults used by existing jobs and their retry hashes.
  const model = input.model ?? DEFAULT_MCP_VIDEO_MODEL_ID;
  const hasStart = input.operation === 'generate' && sourceCount(input) === 1;
  const adaptive = (input.operation === 'reference' && (isWanPrime(model) || model === 'minimax-h3-max'))
    || (model === 'happy-wan-prime' && (hasStart || input.end_frame));
  const auto = hasStart && (model === 'veo-3-1' || isSeedance26(model));
  return {
    ...input,
    ...(hdr ? { hdr: true } : {}),
    duration_seconds: input.duration_seconds ?? (model === 'veo-3-1' ? 8 : 5),
    aspect_ratio: input.aspect_ratio ?? (adaptive ? 'adaptive' : auto ? 'auto' : '16:9'),
  };
}).superRefine((input, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  const sources = sourceCount(input);
  const kling = input.model === 'kling-4';
  const veo = input.model === 'veo-3-1';
  const video = MCP_RUN_MODELS.video.find(option => option.id === (input.model ?? DEFAULT_MCP_VIDEO_MODEL_ID))!;
  const seedance26 = isSeedance26(video.id);
  const happyWan = video.id === 'happy-wan-prime';
  if (input.end_frame && (!video.supports_end_frame || input.operation !== 'generate' || (sources !== 1 && !video.supports_end_frame_only))) {
    issue('end_frame requires a supported model and generate. Supply a start image unless using Happy Wan Prime.');
  }
  if (input.negative_prompt !== undefined && (!veo || input.operation !== 'generate')) issue('negative_prompt requires Veo 3.1 generate.');
  if (input.hdr && !supportsVideoHdr(video.id, input.video_resolution)) issue('HDR requires Happy Wan Prime with video_resolution set to 4k.');
  if (!video.supports_audio && input.generate_audio) issue(`${video.id} does not support audio generation.`);
  const promptLimit = happyWan ? HAPPY_WAN_PROMPT_LIMIT : veo ? 20_000 : 10_000;
  if (input.prompt && input.prompt.length > promptLimit) issue(`Shorten the prompt to ${promptLimit.toLocaleString('en-US')} characters.`);
  if (!video.supports_text_to_video && input.prompt !== undefined && input.prompt.length < 3) issue('Enter at least 3 prompt characters.');
  if (input.operation === 'reference') {
    if (sourceCount(input)) issue('For reference, provide reference_images and/or reference_videos without a primary source.');
    const images = input.reference_images?.length ?? 0;
    const videos = input.reference_videos?.length ?? 0;
    if (!images && !videos) issue('Provide at least one reference image or clip.');
    const model = MCP_RUN_MODELS.reference_video.find(option => option.id === (input.model ?? 'seedance-2-5'));
    if (!model) issue('Select a reference video model from get_context.run_models.reference_video.');
    else {
      if (images > model.max_images || videos > model.max_videos || images + videos > model.max_references) {
        issue(`${model.id} accepts up to ${model.max_images} images and ${model.max_videos} clips.`);
      }
      if (!model.aspect_ratios.includes(input.aspect_ratio!)) issue('Unsupported reference video aspect ratio for this model.');
      if (!model.duration_seconds.includes(input.duration_seconds!)) issue('Unsupported reference video duration for this model.');
      if (input.video_resolution && !model.resolutions.includes(input.video_resolution)) issue('Unsupported reference video resolution for this model.');
    }
  } else {
    const textToVideo = input.operation === 'generate' && video.supports_text_to_video && sources === 0;
    if (!textToVideo && sources !== 1) issue('Choose exactly one of asset_id, source, or upload_id.');
    if (input.reference_images || input.reference_videos) issue('Use the reference operation for reference images and clips.');
    const kind = input.operation === 'generate' ? 'image' : 'video';
    if (input.source && input.source.media_type !== kind) issue(`The source must be ${kind}.`);
    if (input.operation === 'generate') {
      const followsFrame = (sources === 1 || input.end_frame) && video.start_frame_aspect_ratios?.includes(input.aspect_ratio!);
      if (!followsFrame && !video.aspect_ratios.includes(input.aspect_ratio!)) issue('Unsupported aspect ratio for this video model. See get_context for options.');
      if (!video.duration_seconds.includes(input.duration_seconds!)) issue('Unsupported video duration for this model.');
      if (input.video_resolution && !video.resolutions.includes(input.video_resolution)) issue('Unsupported generation resolution for this model.');
    } else {
      if (input.model || input.video_resolution || input.generate_audio !== undefined) issue('Model, video_resolution, and generate_audio are only available for generate and reference.');
      if (input.aspect_ratio === 'adaptive' || input.duration_seconds! < 3 || input.duration_seconds! > 30) issue('Unsupported aspect ratio or duration for this operation.');
    }
  }
  if ((input.operation === 'reference' || (input.operation === 'generate' && !((kling || seedance26) && sources === 1))) && !input.prompt) issue('A motion prompt is required.');
  if (input.operation === 'outpaint' && !['16:9', '9:16', '1:1'].includes(input.aspect_ratio!)) issue('Outpaint supports 16:9, 9:16, or 1:1.');
  if (input.operation === 'outpaint' && (!input.source_duration_seconds || !input.source_width || !input.source_height)) {
    ctx.addIssue({ code: 'custom', message: 'Source duration, width and height are required for video outpaint.' });
  }
});

export const GetJobInputSchema = z.object({ job_id: z.string().uuid() }).strict();
export type ProcessImageInput = z.infer<typeof ProcessImageInputSchema>;
export type ProcessVideoInput = z.infer<typeof ProcessVideoInputSchema>;
