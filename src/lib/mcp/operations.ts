import { FAL_MODELS, FAL_NODE_ENDPOINTS } from '@/lib/api/models';
import { buildReferenceVideoInput } from '@/lib/api/referenceVideo';
import { buildVideoOutpaintInput } from '@/lib/api/videoOutpaint';
import { getCustomImageSize } from '@/lib/falPricing';
import type { FlowNode } from '@/types';
import type { ProcessImageInput, ProcessVideoInput } from './mediaSchemas';

export { MCP_RUN_MODELS } from './mediaSchemas';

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
    const config = FAL_MODELS[model];
    const images = sourceUrl ? [sourceUrl, ...referenceUrls] : [];
    if (referenceUrls.length !== (input.reference_images?.length ?? 0)) throw new OperationError('Resolve all image references before submitting.');
    const settings = 'usesImageSize' in config
      ? { image_size: getCustomImageSize(input.aspect_ratio, input.resolution, config.pricing) }
      : { aspect_ratio: input.aspect_ratio, resolution: input.resolution, ...(model === 'nano-banana-3' ? { output_format: 'png' } : {}) };
    return {
      endpoint: input.operation === 'edit' ? config.editEndpoint : config.endpoint,
      model, nodeType: 'imageGenNode', usage: 'generation',
      input: { prompt: input.prompt, ...settings, ...(images.length ? { image_urls: images } : {}) },
      nodeData: {
        status: 'processing', model, prompt: input.prompt, aspectRatio: input.aspect_ratio, resolution: input.resolution,
        numImages: 1, outputFormat: 'png', imagePortCount: images.length, inputImageUrls: [],
      },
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

export function buildMcpVideoOperation(input: ProcessVideoInput, sourceUrl?: string, referenceUrls: string[] = [], videoReferenceUrls: string[] = []): Operation {
  const generateAudio = input.generate_audio ?? false;
  if (input.operation === 'reference') {
    if (referenceUrls.length !== (input.reference_images?.length ?? 0) || videoReferenceUrls.length !== (input.reference_videos?.length ?? 0)) {
      throw new OperationError('Resolve all image and clip references before submitting.');
    }
    const model = input.model ?? 'seedance-2-5';
    // Canvas prompt tags are lowercase. Normalize Seedance's @Image1/@Video1
    // spellings too, so the shared compiler checks every referenced index.
    const prompt = input.prompt?.replace(/(?<!\w)@(?:image|video)\d+(?!\w)/gi, tag => tag.toLowerCase());
    const settings = {
      model, prompt, aspectRatio: input.aspect_ratio, videoResolution: input.video_resolution ?? '720p',
      referenceDuration: input.duration_seconds, generateAudio,
    };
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
  if (!sourceUrl) throw new OperationError('A source file is required.');
  if (input.operation === 'generate') {
    const model = input.model ?? 'kling-3-pro';
    const videoResolution = input.video_resolution ?? (model === 'kling-3-pro' ? '1080p' : '720p');
    return {
      endpoint: FAL_MODELS[model].imageToVideoEndpoint, model, nodeType: 'videoGenNode', usage: 'generation',
      input: {
        prompt: input.prompt, duration: String(input.duration_seconds), generate_audio: generateAudio,
        ...(model === 'kling-3-pro' ? { start_image_url: sourceUrl } : { image_url: sourceUrl, resolution: videoResolution }),
      },
      nodeData: { status: 'processing', model, prompt: input.prompt, aspectRatio: input.aspect_ratio, duration: input.duration_seconds, generateAudio, videoResolution },
      inputKind: 'image', targetHandle: 'start_frame',
    };
  }
  if (input.operation === 'upscale') return {
    endpoint: FAL_NODE_ENDPOINTS.videoUpscale.endpoint, model: FAL_NODE_ENDPOINTS.videoUpscale.endpoint, nodeType: 'videoUpscaleNode', usage: 'video-upscale',
    input: { video_url: sourceUrl, upscale_factor: input.scale_factor, H264_output: true },
    nodeData: { status: 'processing', upscaleFactor: input.scale_factor }, inputKind: 'video', targetHandle: 'video_in',
  };
  const outpaint = buildVideoOutpaintInput({ model: 'ltx-2.5', videoUrl: sourceUrl, aspectRatio: input.aspect_ratio, resolution: '720p',
    duration: input.source_duration_seconds, sourceWidth: input.source_width, sourceHeight: input.source_height, anchor: 'center', sourceScale: 1 });
  return {
    endpoint: outpaint.model.endpoint, model: outpaint.model.endpoint, nodeType: 'modifyNode', usage: 'video-outpaint', input: outpaint.input,
    nodeData: { status: 'processing', model: 'nano-banana-3', mode: 'expand', outpaintModel: 'ltx-2.5', outpaintAspectRatio: input.aspect_ratio, outpaintResolution: '720p', outpaintAnchor: 'center', outpaintSourceScale: 1 },
    inputKind: 'video', targetHandle: 'image',
  };
}
