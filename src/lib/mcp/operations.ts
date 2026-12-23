import { FAL_MODELS, FAL_NODE_ENDPOINTS, isWanPrime } from '@/lib/api/models';
import { buildReferenceVideoInput, supportsVideoHdr } from '@/lib/api/referenceVideo';
import { buildVideoOutpaintInput } from '@/lib/api/videoOutpaint';
import { getCustomImageSize, getTieredImageSize } from '@/lib/falPricing';
import type { FlowNode } from '@/types';
import { DEFAULT_MCP_VIDEO_MODEL_ID, MCP_RUN_MODELS, type ProcessImageInput, type ProcessVideoInput } from './mediaSchemas';
import { buildMcpGptImage26Input } from './gptImage26';
import { buildMcpStyleImageRequest } from './extraImageModels';

export { MCP_RUN_MODELS };

export interface Operation {
  endpoint: string; model: string; input: Record<string, unknown>; nodeType: FlowNode['type'];
  nodeData: Record<string, unknown>; inputKind?: 'image' | 'video'; targetHandle?: string; usage: string;
}

class OperationError extends Error {
  readonly status = 400;
  readonly code = 'invalid_input';
}

// URLs are short-lived provider inputs. The canvas and job keep durable GCS references only.
export function buildMcpImageOperation(input: ProcessImageInput, sourceUrl?: string, referenceUrls: string[] = []): Operation {
  if (input.operation !== 'generate' && !sourceUrl) throw new OperationError('A source image is required.');
  if (input.operation === 'generate' || input.operation === 'edit') {
    const model = input.model ?? 'nano-banana-3';
    const images = sourceUrl ? [sourceUrl, ...referenceUrls] : referenceUrls;
    if (referenceUrls.length !== (input.reference_images?.length ?? 0)) throw new OperationError('Resolve all image references before submitting.');
    const nodeData = {
      status: 'processing', model, prompt: input.prompt, aspectRatio: input.aspect_ratio, resolution: input.resolution,
      numImages: 1, outputFormat: input.output_format ?? 'png', imagePortCount: images.length, inputImageUrls: [],
    };
    if (model === 'recraft-v4' || model === 'krea-2-large') {
      if (input.operation !== 'generate' || sourceUrl) throw new OperationError('Use generate with style references only.');
      return { ...buildMcpStyleImageRequest(model, input, images), model, nodeType: 'imageGenNode', usage: 'generation', nodeData };
    }
    const config = FAL_MODELS[model];
    const settings = 'imageSizeMultiple' in config
      ? { image_size: getTieredImageSize(input.aspect_ratio, input.resolution, config.imageSizeMultiple), output_format: nodeData.outputFormat }
      : 'usesImageSize' in config
        ? { image_size: getCustomImageSize(input.aspect_ratio, input.resolution, config.pricing) }
        : { aspect_ratio: input.aspect_ratio, resolution: input.resolution, ...(model === 'nano-banana-3' ? { output_format: 'png' } : {}) };
    return {
      endpoint: input.operation === 'edit' ? config.editEndpoint : config.endpoint,
      model, nodeType: 'imageGenNode', usage: 'generation',
      input: model === 'gpt-image-2-6' ? buildMcpGptImage26Input(input, images)
        : { prompt: input.prompt, ...settings, ...(images.length ? { image_urls: images } : {}) },
      nodeData,
      ...(sourceUrl ? { inputKind: 'image' as const, targetHandle: 'ref_0' } : {}),
    };
  }
  if (input.operation === 'remove_background') return {
    endpoint: FAL_MODELS['ideogram-remove-bg'].endpoint, model: 'ideogram-remove-bg', nodeType: 'removeBgNode', usage: 'remove-background',
    input: { image_url: sourceUrl }, nodeData: { status: 'processing' }, inputKind: 'image', targetHandle: 'image',
  };
  return {
    endpoint: FAL_MODELS.seedvr2.endpoint, model: 'seedvr2', nodeType: 'upscaleNode', usage: 'image-upscale',
    input: { image_url: sourceUrl, upscale_factor: input.scale_factor },
    nodeData: { status: 'processing', model: 'seedvr2', scaleFactor: input.scale_factor }, inputKind: 'image', targetHandle: 'image',
  };
}

export function buildMcpVideoOperation(
  input: ProcessVideoInput, sourceUrl?: string, referenceUrls: string[] = [], videoReferenceUrls: string[] = [], endFrameUrl?: string,
): Operation {
  const model = input.model ?? (input.operation === 'reference' ? 'seedance-2-5' : DEFAULT_MCP_VIDEO_MODEL_ID);
  const video = MCP_RUN_MODELS.video.find(option => option.id === model);
  const defaults = input.operation === 'reference'
    ? MCP_RUN_MODELS.reference_video.find(option => option.id === model) : video;
  if (!defaults) throw new OperationError('Unsupported model for this video operation.');
  const isVeo = model === 'veo-3-1';
  const isWan = isWanPrime(model);
  const isMiniMax = model === 'minimax-h3' || model === 'minimax-h3-max';
  const generateAudio = input.generate_audio ?? defaults.default_audio;
  if (input.hdr && !supportsVideoHdr(model, input.video_resolution)) {
    throw new OperationError('HDR requires Happy Wan Prime with video_resolution set to 4k.');
  }
  const hdr = input.hdr ? { hdr: true } : {};
  const videoResolution = input.video_resolution ?? defaults.default_resolution;
  const duration = input.duration_seconds ?? defaults.default_duration_seconds;
  const aspectRatio = input.aspect_ratio ?? (isVeo && sourceUrl ? 'auto' : defaults.default_aspect_ratio);
  if (input.operation === 'reference') {
    if (referenceUrls.length !== (input.reference_images?.length ?? 0) || videoReferenceUrls.length !== (input.reference_videos?.length ?? 0)) {
      throw new OperationError('Resolve all image and clip references before submitting.');
    }
    // The shared compiler validates lowercase canvas tags and emits each provider's spelling.
    const prompt = input.prompt?.replace(/(?<!\w)@(?:image|video)\d+(?!\w)/gi, tag => tag.toLowerCase());
    const settings = { model, prompt, aspectRatio, videoResolution, referenceDuration: duration, generateAudio, ...hdr };
    try {
      const request = buildReferenceVideoInput({ ...settings, referenceImageUrls: referenceUrls, referenceVideoUrls: videoReferenceUrls });
      return {
        ...request, model, nodeType: 'referenceVideoNode', usage: 'generation',
        nodeData: { ...settings, status: 'processing' },
        inputKind: referenceUrls.length ? 'image' : 'video', targetHandle: referenceUrls.length ? 'reference_images' : 'reference_videos',
      };
    } catch (error) {
      // The shared reference builder also validates @ImageN / @VideoN indexes in prompts.
      throw new OperationError(error instanceof Error ? error.message : 'Invalid reference video inputs.');
    }
  }
  if (input.operation === 'generate') {
    // An unresolved frame must never turn an image request into a paid text-only job.
    if (!sourceUrl && (input.asset_id || input.upload_id || input.source || !video?.supports_text_to_video)) {
      throw new OperationError('A source file is required.');
    }
    if (!!input.end_frame !== !!endFrameUrl || (endFrameUrl && (!video?.supports_end_frame || (!sourceUrl && !video.supports_end_frame_only)))) {
      throw new OperationError(video?.supports_end_frame_only ? 'Resolve the requested end frame before submitting.'
        : 'Resolve both start and end frames before submitting to a model that supports them.');
    }
    const hasFrame = !!(sourceUrl || endFrameUrl);
    const prompt = input.prompt ?? '';
    let settings: Record<string, unknown>;
    if (model === 'kling-4' || isWan || isMiniMax) {
      settings = {
        duration, resolution: videoResolution, ...hdr,
        ...(!hasFrame ? { aspect_ratio: aspectRatio } : {}),
        ...(sourceUrl ? { [isMiniMax ? 'image_url' : 'start_image_url']: sourceUrl } : {}),
        ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
        ...(isWan ? { audio: generateAudio } : {}),
      };
    } else if (isVeo) {
      settings = {
        duration: `${duration}s`, resolution: videoResolution, aspect_ratio: aspectRatio, generate_audio: generateAudio,
        ...(sourceUrl ? { image_url: sourceUrl } : {}),
        ...(input.negative_prompt ? { negative_prompt: input.negative_prompt } : {}),
      };
    } else {
      settings = {
        duration: String(duration), generate_audio: generateAudio, resolution: videoResolution,
        ...(sourceUrl ? { image_url: sourceUrl } : { aspect_ratio: aspectRatio }),
        ...(endFrameUrl ? { end_image_url: endFrameUrl } : {}),
      };
    }
    return {
      endpoint: hasFrame ? FAL_MODELS[model].imageToVideoEndpoint : FAL_MODELS[model].endpoint,
      model, nodeType: 'videoGenNode', usage: 'generation', input: { prompt, ...settings },
      nodeData: {
        status: 'processing', model, prompt, duration, generateAudio, videoResolution, ...hdr,
        // Saved video nodes require a concrete fallback when the frame determines the ratio.
        aspectRatio: aspectRatio === 'auto' || aspectRatio === 'adaptive' ? '16:9' : aspectRatio,
        ...(input.negative_prompt ? { negativePrompt: input.negative_prompt } : {}),
      },
      ...(hasFrame ? { inputKind: 'image' as const, targetHandle: sourceUrl ? 'start_frame' : 'end_frame' } : {}),
    };
  }
  if (!sourceUrl) throw new OperationError('A source file is required.');
  if (input.operation === 'upscale') return {
    endpoint: FAL_NODE_ENDPOINTS.videoUpscale.endpoint, model: FAL_NODE_ENDPOINTS.videoUpscale.endpoint, nodeType: 'videoUpscaleNode', usage: 'video-upscale',
    input: { video_url: sourceUrl, upscale_factor: input.scale_factor, H264_output: true },
    nodeData: { status: 'processing', upscaleFactor: input.scale_factor }, inputKind: 'video', targetHandle: 'video_in',
  };
  const outpaint = buildVideoOutpaintInput({ model: 'ltx-2.5', videoUrl: sourceUrl, aspectRatio, resolution: '720p',
    duration: input.source_duration_seconds, sourceWidth: input.source_width, sourceHeight: input.source_height, anchor: 'center', sourceScale: 1 });
  return {
    endpoint: outpaint.model.endpoint, model: outpaint.model.endpoint, nodeType: 'modifyNode', usage: 'video-outpaint', input: outpaint.input,
    nodeData: { status: 'processing', model: 'nano-banana-3', mode: 'expand', outpaintModel: 'ltx-2.5', outpaintAspectRatio: aspectRatio, outpaintResolution: '720p', outpaintAnchor: 'center', outpaintSourceScale: 1 },
    inputKind: 'video', targetHandle: 'image',
  };
}
