import { MODELS } from '@/lib/api/models';
import { GENJUTSU_MODES, genjutsuInputError, getReferenceVideoModel } from '@/lib/api/referenceVideo';
import { isClientId } from '@/lib/flowClients';
import { type GenerationAttemptInput } from '@/lib/generationAttempt';
import { readPromptSnapshot } from '@/lib/generationPromptHistory';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';
import { creditCost, submitBillable } from './billing';
import { HiggsfieldAuthError } from './auth';
import { type CallTool, type Fields, HiggsfieldError, object } from './mcp';

const SOUL = 'higgsfield-soul-2';
const GENJUTSU = 'higgsfield-genjutsu';

function media(value: unknown, userId: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 30) throw new HiggsfieldError('Invalid reference media.');
  return value.map(item => {
    if (typeof item !== 'string' || item.length > 16_000) throw new HiggsfieldError('Invalid reference media.');
    const ref = canonicalizeGcsUrl(item);
    if ((!ref.startsWith('gcs:' + userId + '/') && !ref.startsWith('gcs:refs/' + userId + '/'))
        || ref.includes('\\') || ref.split('/').some(part => !part || part === '..' || part === '.')) {
      throw new HiggsfieldError('Use reference media uploaded to your Glide account.', 403);
    }
    return ref;
  });
}

function style(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[\w.:-]{1,200}$/.test(value)) throw new HiggsfieldError('Select a valid Higgsfield style.');
  return value;
}

export function parseGeneration(value: unknown, userId: string) {
  const body = object(value);
  const { model, sourceType, sourceId, nodeId, generationRunId, previousIdentity } = body;
  if (model !== SOUL && model !== GENJUTSU) throw new HiggsfieldError('Unknown Higgsfield model.');
  if (!isClientId(sourceId) || (sourceType !== 'canvas' && sourceType !== 'chat')
      || (sourceType === 'chat' && model !== SOUL)) throw new HiggsfieldError('Invalid generation source.');
  const image = model === SOUL;
  const count = body.generationSlotCount ?? 1;
  const slot = body.slotIndex ?? 0;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > (image ? 4 : 1)
      || typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot >= count
      || (body.numImages !== undefined && body.numImages !== 1)) throw new HiggsfieldError('Invalid generation slot.');
  const attempt: GenerationAttemptInput = { sourceType, sourceId };
  if (sourceType === 'canvas') {
    if (typeof nodeId !== 'string' || !nodeId || !isClientId(generationRunId) || typeof previousIdentity !== 'string') {
      throw new HiggsfieldError('Save this canvas and try again.');
    }
    Object.assign(attempt, { nodeId, generationRunId, previousIdentity, generationSlotCount: count });
  }
  const images = media(body.referenceImageUrls, userId);
  const videos = media(body.referenceVideoUrls, userId);
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  const resolution = image ? body.resolution : body.videoResolution;
  if (typeof resolution !== 'string') throw new HiggsfieldError('Select a resolution.');
  const endpoint = image ? 'higgsfield/soul-2' : 'higgsfield/genjutsu';
  const parameters = {
    endpoint, provider: 'higgsfield', generationRunId: attempt.generationRunId, slotIndex: slot,
    promptSnapshot: readPromptSnapshot(body.promptSnapshot), resolution,
  };
  if (image) {
    const { aspectRatio } = body;
    const styleId = style(body.higgsfieldStyleId);
    const soulId = body.higgsfieldSoulId;
    if (soulId !== undefined && !isClientId(soulId)) throw new HiggsfieldError('Choose a saved Soul character.');
    if (!prompt || prompt.length > 10_000) throw new HiggsfieldError('Enter a prompt of up to 10,000 characters.');
    if (typeof aspectRatio !== 'string' || !MODELS[SOUL].supportedAspectRatios.includes(aspectRatio)
        || !MODELS[SOUL].supportedResolutions.includes(resolution)) throw new HiggsfieldError('Invalid Soul 2 settings.');
    if (videos.length || images.length > 1 || ((styleId || soulId) && images.length)) {
      throw new HiggsfieldError('Choose a single reference image or use Soul styles and characters.');
    }
    return { attempt, model, kind: 'image' as const, images, videos, prompt, endpoint,
      parameters: { ...parameters, aspectRatio, higgsfieldStyleId: styleId, higgsfieldSoulId: soulId } };
  }

  const mode = GENJUTSU_MODES.find(item => item.id === body.genjutsuMode);
  const config = getReferenceVideoModel(GENJUTSU, mode?.id);
  if (!mode || !config?.resolutions.includes(resolution) || body.generationMode !== 'reference-to-video') {
    throw new HiggsfieldError('Invalid Genjutsu settings.');
  }
  const preset = mode.id === 'restyle' ? style(body.genjutsuPreset) : undefined;
  if (preset && !/^genjutsu-style:.+/.test(preset)) throw new HiggsfieldError('Select a Genjutsu style.');
  const error = genjutsuInputError(mode, images.length, videos.length, null, prompt, !!preset);
  if (error) throw new HiggsfieldError(error);
  return { attempt, model, kind: 'video' as const, images, videos, prompt: preset ? '' : prompt, endpoint,
    parameters: { ...parameters, generationMode: 'reference-to-video', genjutsuMode: mode.id,
      genjutsuPreset: preset, referenceVideoUrls: videos } };
}

export type GenerationInput = ReturnType<typeof parseGeneration>;

export function acceptedJob(data: Fields) {
  const result = object(data.data);
  // generate_image and generate_video return one generation per results[]
  // entry. execute_preset returns job_ids instead. request_id is a trace ID.
  const results = data.results ?? result.results;
  const generation = object(Array.isArray(results) ? results[0] : undefined);
  const job = object(data.generation ?? result.generation ?? data.job ?? result.job);
  const list = data.job_ids ?? data.jobs ?? result.job_ids ?? result.jobs ?? data.items;
  const first = Array.isArray(list) ? list[0] : undefined;
  const id = generation.id ?? data.job_id ?? data.jobId ?? result.job_id ?? result.jobId ?? job.id ?? job.job_id
    ?? (typeof first === 'string' ? first : object(first).job_id ?? object(first).id)
    ?? (data.status && data.id);
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) {
    throw new HiggsfieldError('No job ID returned. Ask a Glide admin to check Higgsfield Assets before retrying.', 502);
  }
  const credits = creditCost(data);
  return { jobId: id, ...(typeof credits === 'number' && credits >= 0 ? { credits } : {}) };
}

// The MCP server accepts confirmed media IDs, never arbitrary user-supplied tools or parameters.
export async function submitGeneration(call: CallTool, userId: string, id: string, input: GenerationInput, images: string[], video?: string) {
  const p = input.parameters;
  if (input.kind === 'video' && !video) throw new HiggsfieldError('A source video is required.');
  if (input.kind === 'video' && input.parameters.genjutsuMode === 'restyle') {
    const preset_id = input.parameters.genjutsuPreset;
    const inputs = { video: [video], resolution: p.resolution, ...(images.length ? { references: images } : {}) };
    const detail = await call('get_presets', { source: 'genjutsu', category: 'all', preset_id, initial_inputs: inputs });
    const execution = object(detail.execution ?? object(detail.preset).execution ?? object(detail.data).execution);
    const readiness = object(execution.readiness);
    const issues = [readiness.missing, readiness.missing_inputs, readiness.invalid, readiness.errors];
    if (execution.available !== true || execution.readiness === false || readiness.ready === false
        || readiness.valid === false || readiness.can_execute === false
        || issues.some(values => Array.isArray(values) && values.length > 0)) {
      throw new HiggsfieldError('This style is unavailable for your clip. Check the inputs or select another style.');
    }
    // The generic video quote tool cannot price a preset.
    const estimate = creditCost(execution, true) ?? creditCost(detail, true);
    return acceptedJob(await submitBillable(call, userId, id, 'genjutsu', estimate, {
      tool: 'execute_preset', args: { source: 'genjutsu', preset_id, inputs },
    }));
  }
  const medias = images.map(value => ({ role: 'image', value }));
  if (video) medias.push({ role: 'video', value: video });
  const params = {
    ...(input.prompt ? { prompt: input.prompt } : {}),
    ...(medias.length ? { medias } : {}),
    ...(input.kind === 'image' ? {
      model: 'soul_2', quality: p.resolution.toLowerCase(), aspect_ratio: input.parameters.aspectRatio,
      ...(input.parameters.higgsfieldSoulId ? { soul_id: input.parameters.higgsfieldSoulId } : {}),
      ...(input.parameters.higgsfieldStyleId ? { style_id: input.parameters.higgsfieldStyleId } : {}),
    } : {
      model: input.parameters.genjutsuMode === 'motion-transfer' ? 'hf_mult_motion_control' : 'hf_mult_replace_object',
      resolution: p.resolution,
    }),
  };
  const image = input.kind === 'image';
  let quote: Fields = {};
  try {
    quote = await call(image ? 'estimate_image_cost' : 'estimate_video_cost', { params });
  } catch (error) {
    if (error instanceof HiggsfieldAuthError) throw error;
    // A missing quote is recorded as unpriced. The ledger blocks unpriced
    // submissions when an admin has enabled a cap.
  }
  const ref = quote.quote_ref ?? object(quote.data).quote_ref;
  const quoted = typeof ref === 'string' && ref.trim() && ref.length <= 4096;
  return acceptedJob(await submitBillable(call, userId, id, image ? 'soul-2' : 'genjutsu', creditCost(quote, true), {
    tool: image ? 'generate_image' : 'generate_video', args: { params: quoted ? { ref } : params },
  }));
}

export function readJob(data: Fields, expectedId?: string) {
  const nested = object(data.data);
  const job = object(data.generation ?? nested.generation ?? data.job ?? nested.job ?? data.data ?? data);
  if (expectedId && job.id !== undefined && job.id !== expectedId) {
    throw new HiggsfieldError('Higgsfield returned a different job. Glide will check again.', 503);
  }
  const status = String(job.status ?? data.status ?? '').toLowerCase();
  if (['failed', 'error', 'rejected', 'canceled', 'cancelled', 'expired', 'nsfw', 'blocked', 'ip_detected'].includes(status)) {
    return { status: 'failed' as const, error: 'Higgsfield could not complete this generation. Ask a Glide admin to check Higgsfield Assets for details.' };
  }
  if (!['completed', 'succeeded', 'success', 'done', 'finished'].includes(status)) {
    if (!status) throw new HiggsfieldError('Higgsfield has not confirmed the job status.', 503);
    const seconds = Number(data.poll_after_seconds ?? job.poll_after_seconds);
    return { status: 'pending' as const, pollAfter: Number.isFinite(seconds) && seconds > 0 ? seconds : 5 };
  }
  const result = object(job.result ?? data.result);
  const outputs = job.outputs ?? job.results ?? result.images ?? result.videos ?? job.images ?? job.videos;
  const first = Array.isArray(outputs) ? outputs[0] : undefined;
  const files = object(job.results);
  // miniatures and input previews are never a finished generation.
  const url = (files.previewSource !== 'input' ? files.rawUrl : undefined)
    ?? job.result_url ?? data.result_url ?? result.url ?? job.output_url ?? job.media_url
    ?? object(result.image).url ?? object(result.video).url ?? object(job.image).url ?? object(job.video).url
    ?? (typeof first === 'string' ? first : object(first).url) ?? job.url;
  if (typeof url !== 'string') throw new HiggsfieldError('Waiting for Higgsfield to return the media file.', 503);
  return { status: 'completed' as const, url };
}
