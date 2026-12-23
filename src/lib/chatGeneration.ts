import { MODELS, getDefaultImageModel, getDefaultVideoModel } from '@/lib/api/models';
import { getVideoGenerationSettings } from '@/lib/videoGenerationSettings';
import type { ChatMode, ChatSettings } from '@/types';
import { imageOutputFormats, normalizeImageFormat } from '@/lib/imageOutputFormats';

export function normalizeChatSettings(mode: ChatMode, settings: ChatSettings): ChatSettings {
  const candidate = settings.model === 'seedance-2-mini' ? undefined : MODELS[settings.model];
  const model = candidate?.type === mode ? candidate : mode === 'image' ? getDefaultImageModel() : getDefaultVideoModel();
  if (mode === 'video') {
    // Keep the full-quality resolution when toggling drafts; the effective value is 480p.
    const video = getVideoGenerationSettings({ ...settings, model: model.id, draftMode: false });
    return { ...settings, model: model.id, aspectRatio: video.aspectRatio, duration: video.duration, hdr: video.hdr,
      videoResolution: video.resolution, draftMode: model.id === 'seedance-2-5' && settings.draftMode === true };
  }
  return { ...settings, model: model.id, draftMode: false, hdr: false,
    outputFormat: normalizeImageFormat(model.id, settings.outputFormat),
    aspectRatio: model.supportedAspectRatios.includes(settings.aspectRatio) ? settings.aspectRatio : model.supportedAspectRatios[0],
    resolution: model.supportedResolutions.includes(settings.resolution) ? settings.resolution : model.supportedResolutions[0] ?? '1K',
  };
}

export function buildChatGenerationRequest(
  mode: ChatMode, settings: ChatSettings, prompt: string, referenceImages: string[], sessionId: string,
) {
  const normalized = normalizeChatSettings(mode, settings);
  const common = { model: normalized.model, prompt, aspectRatio: normalized.aspectRatio,
    sourceType: 'chat' as const, sourceId: sessionId };
  if (mode === 'image') {
    const referenceImageUrls = referenceImages.filter(Boolean);
    const soul = normalized.model === 'higgsfield-soul-2';
    if (soul && referenceImageUrls.length > 1) throw new Error('Soul 2 accepts one reference image. Remove the extra images to continue.');
    return { ...common, resolution: normalized.resolution, numImages: 1,
      ...(imageOutputFormats(normalized.model).length > 1 ? { outputFormat: normalized.outputFormat } : {}),
      ...(soul && !referenceImageUrls.length && normalized.higgsfieldStyleId ? { higgsfieldStyleId: normalized.higgsfieldStyleId } : {}),
      ...(soul && !referenceImageUrls.length && normalized.higgsfieldSoulId ? { higgsfieldSoulId: normalized.higgsfieldSoulId } : {}),
      referenceImageUrls };
  }
  const video = getVideoGenerationSettings({ ...normalized, startFrameUrl: referenceImages[0], endFrameUrl: referenceImages[1] });
  return { ...common, duration: video.duration, videoResolution: video.resolution,
    ...(video.hdr ? { hdr: true } : {}),
    draft: video.draftMode, generateAudio: video.supportsAudio ? normalized.generateAudio ?? true : undefined,
    startFrameUrl: referenceImages[0] || undefined,
    endFrameUrl: video.supportsEndFrame ? referenceImages[1] || undefined : undefined };
}
