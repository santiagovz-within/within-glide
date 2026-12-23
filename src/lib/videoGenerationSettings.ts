import { FAL_MODELS, isSeedance26, isWanPrime, VIDEO_MODELS } from '@/lib/api/models';
import { supportsVideoHdr } from '@/lib/api/referenceVideo';
import type { VideoGenNodeData } from '@/types';

type VideoResolution = NonNullable<VideoGenNodeData['videoResolution']>;
const LOCKED_RESOLUTIONS: Partial<Record<string, VideoResolution>> = {
  'seedance-2-mini': '720p',
};
const SEEDANCE_26_DURATIONS = Array.from({ length: 27 }, (_, index) => index + 4);
const DURATIONS: Record<string, number[]> = {
  'veo-3-1': [4, 6, 8],
  'kling-4': Array.from({ length: 28 }, (_, index) => index + 3),
  'seedance-2': [4, 5, 8, 10, 15],
  'seedance-2-5': [4, 5, 8, 10, 15, 20, 25, 30],
  'seedance-2-6': SEEDANCE_26_DURATIONS,
  'seedance-2-6-flash': SEEDANCE_26_DURATIONS,
  'seedance-2-mini': [4, 5, 8, 10],
  'flux-3': [5, 8, 10, 15, 20],
  'minimax-h3': [5, 8, 10, 15],
  'minimax-h3-max': [5, 8, 10, 15],
  'wan-3-prime': [3, 5, 8, 10, 15, 20, 25, 30],
  'happy-wan-prime': Array.from({ length: 44 }, (_, index) => index + 2),
};

/** Shared by the canvas video node and the Image & Video composer. */
export function getVideoGenerationSettings(data: Partial<VideoGenNodeData>) {
  const model = VIDEO_MODELS.find(option => option.id === data.model) ?? VIDEO_MODELS[0];
  const isSeedance = model.id.startsWith('seedance-');
  const isHappyWan = model.id === 'happy-wan-prime';
  const draftMode = model.id === 'seedance-2-5' && data.draftMode === true;
  const lockedResolution = draftMode ? '480p' : LOCKED_RESOLUTIONS[model.id];
  const resolutions = (lockedResolution ? [lockedResolution] : model.supportedResolutions) as VideoResolution[];
  const storedResolution = data.videoResolution ?? data.seedanceResolution;
  const resolution = storedResolution && resolutions.includes(storedResolution)
    ? storedResolution : isHappyWan ? '1080p' : resolutions[0];
  const durations = DURATIONS[model.id] ?? [3, 5, 8, 10];
  const defaultDuration = model.id === 'veo-3-1' ? 8 : durations[0];
  const requestedDuration = data.duration ?? (model.id === 'veo-3-1' ? 8 : 5);
  const fal = FAL_MODELS[model.id as keyof typeof FAL_MODELS];
  const hasFrame = !!data.startFrameUrl || (isHappyWan && !!data.endFrameUrl);
  const followsInputAspect = hasFrame
    && (isSeedance26(model.id) || isWanPrime(model.id) || ['kling-4', 'minimax-h3', 'minimax-h3-max'].includes(model.id));
  const hdrAvailable = supportsVideoHdr(model.id, resolution);
  return {
    model, isSeedance, draftMode, lockedResolution, resolutions, durations, resolution,
    hdrAvailable, hdr: hdrAvailable && data.hdr === true,
    duration: durations.includes(requestedDuration) ? requestedDuration : defaultDuration,
    aspectRatio: data.aspectRatio && model.supportedAspectRatios.includes(data.aspectRatio)
      ? data.aspectRatio : model.supportedAspectRatios[0],
    supportsEndFrame: !['flux-3', 'veo-3-1'].includes(model.id),
    supportsEndFrameOnly: isHappyWan,
    supportsAudio: isSeedance || isWanPrime(model.id) || ['flux-3', 'veo-3-1'].includes(model.id),
    confirmHighCost: isSeedance || isHappyWan,
    followsInputAspect,
    endpoint: hasFrame && 'imageToVideoEndpoint' in fal ? fal.imageToVideoEndpoint : fal.endpoint,
  };
}
