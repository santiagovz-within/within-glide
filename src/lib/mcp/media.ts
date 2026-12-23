import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, fal } from '@fal-ai/client';
import { createAdminClient } from '@/lib/supabase/server';
import { submitBudgetedFal, settleFalBudget } from '@/lib/budgetedFal';
import { assertDailyBudget } from '@/lib/dailyBudgetServer';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { fetchFalQueueResult, getFalBillingColumns, mergeFalBillingParameters } from '@/lib/falResult';
import { isTerminalFalError } from '@/lib/falErrors';
import { getSignedReadUrl } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';
import { buildMcpImageOperation, buildMcpVideoOperation, type Operation } from './operations';
import { RecordImageReviewInputSchema, validateImageReview, type ImageReview } from './review';
export { buildMcpImageOperation, buildMcpVideoOperation } from './operations';
import { resolveMcpAsset } from '@/lib/mcp/flows';
import { getMcpNodeMedia, MCP_MAX_EDGES, mcpNodeLimit } from '@/lib/mcp/flowSchema';
import { isSeedance26, isWanPrime, usesStyleReferences } from '@/lib/api/models';
import { ProcessImageInputSchema, ProcessVideoInputSchema, GetJobInputSchema, type MediaReference, type ProcessImageInput, type ProcessVideoInput } from './mediaSchemas';
import type { FlowData, FlowNode } from '@/types';

fal.config({ credentials: process.env.FAL_KEY });

export interface McpMediaActor { userId: string; supabase: SupabaseClient }
type Kind = 'image' | 'video';
type Status = 'submitting' | 'submission_unknown' | 'queued' | 'processing' | 'completed' | 'failed';
interface Job {
  id: string; user_id: string; request_key: string; request_hash: string;
  flow_id: string; node_id: string; generation_id: string; media_type: Kind;
  operation: string; endpoint: string; model: string; parameters: Record<string, unknown>;
  status: Status; provider_request_id: string | null; error_message: string | null;
  output_ref: string | null; attachment: string | null;
  lease_token: string | null; lease_expires_at: string | null; created_at: string; updated_at: string;
}
interface FlowRow { id: string; flow_data: FlowData; updated_at: string; client_id: string | null; is_gcs_only: boolean }
type RunInput = ProcessImageInput | ProcessVideoInput;
interface Inputs {
  sourceRef?: string;
  endFrameRef?: string;
  referenceRefs: string[];
  videoReferenceRefs: string[];
  qaReferenceRefs: string[];
}
function savedInputs(job: Job): Inputs {
  const params = job.parameters as Partial<Inputs>;
  return { sourceRef: params.sourceRef, endFrameRef: params.endFrameRef, referenceRefs: params.referenceRefs ?? [],
    videoReferenceRefs: params.videoReferenceRefs ?? [], qaReferenceRefs: params.qaReferenceRefs ?? [] };
}

export class McpMediaError extends Error {
  constructor(message: string, public status = 400, public code = 'media_operation_error') { super(message); this.name = 'McpMediaError'; }
}

const now = () => new Date().toISOString();
const revision = (previous: string) => new Date(Math.max(Date.now(), Date.parse(previous) + 1)).toISOString();
function graphMetadata(flow: FlowData) {
  return { ...((flow as FlowData & { _mcp?: Record<string, unknown> })._mcp ?? {}), graph_revision: randomUUID() };
}
function requireSaved(error: unknown, action: string) { if (error) throw new McpMediaError(`Could not ${action}. Please retry with the same request_id.`, 503); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
export function mediaRequestHash(kind: Kind, input: ProcessImageInput | ProcessVideoInput) {
  return createHash('sha256').update(canonical({ kind, input })).digest('hex');
}

/** Actual canvas output handles, independent of browser React components. */
export function mcpSourceHandle(type: FlowNode['type'], mediaType: Kind, index = 0): string | null {
  if (type === 'imageGenNode') return mediaType === 'image' && Number.isInteger(index) && index >= 0 && index < 4 ? `image_${index}` : null;
  const handles: Partial<Record<FlowNode['type'], Partial<Record<Kind, string>>>> = {
    imageInputNode: { image: 'image' }, videoInputNode: { video: 'video' },
    mediaInputNode: { image: 'image', video: 'video' },
    videoGenNode: { video: 'video' }, referenceVideoNode: { video: 'video' }, videoUpscaleNode: { video: 'video' },
    modifyNode: { image: 'image', video: 'video' }, upscaleMediaNode: { image: 'image', video: 'video' },
    upscaleNode: { image: 'image' }, removeBgNode: { image: 'image' }, selectNode: { image: 'image' },
    videoToGifNode: { image: 'gif' },
  };
  return handles[type]?.[mediaType] ?? null;
}

async function ownedFlow(actor: McpMediaActor, flowId: string): Promise<FlowRow> {
  const { data, error } = await actor.supabase.from('flows').select('id,flow_data,updated_at,client_id,is_gcs_only').eq('id', flowId).eq('user_id', actor.userId).maybeSingle();
  requireSaved(error, 'load the flow');
  if (!data) throw new McpMediaError('Flow not found.', 404);
  return data as FlowRow;
}

async function loadJob(actor: McpMediaActor, id: string): Promise<Job> {
  const { data, error } = await actor.supabase.from('mcp_jobs').select('*').eq('id', id).eq('user_id', actor.userId).maybeSingle();
  requireSaved(error, 'load the job');
  if (!data) throw new McpMediaError('Job not found.', 404);
  return data as Job;
}

function referenceCostNote(job: Job) {
  const { referenceRefs, videoReferenceRefs } = savedInputs(job);
  if (job.model === 'minimax-h3-max' && job.operation === 'reference') {
    return 'MiniMax H3 Max may charge extra for reference images and clips. The final charge can exceed the initial reservation.';
  }
  if (job.model === 'krea-2-large' && referenceRefs.length) return 'Krea 2 Large charges extra for a style reference.';
  if (!videoReferenceRefs.length) return;
  if (job.model === 'happy-wan-prime') return 'Happy Wan Prime bills input clips and output duration. The final charge can exceed the initial reservation.';
  if (job.model === 'kling-4') return 'Kling 4 reference video pricing depends on the input clips and output duration. The final charge can exceed the initial reservation.';
  if (job.model.startsWith('seedance-')) return 'Seedance bills both input clips and output duration. The final charge can exceed the initial reservation.';
}

async function jobReply(job: Job) {
  const base = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/+$/, '');
  let mediaUrl: string | null = null;
  if (job.output_ref && (!job.parameters.review_before_save || job.parameters.published)) {
    try { mediaUrl = await getSignedReadUrl(job.output_ref.slice(4)); } catch { /* Completion remains visible during signing outages. */ }
  }
  const metadata = job.parameters.outputMetadata && typeof job.parameters.outputMetadata === 'object' ? job.parameters.outputMetadata as Record<string, unknown> : {};
  const held = job.parameters.review_before_save === true && !job.parameters.published;
  const review = job.parameters.review as ImageReview | undefined;
  const costNote = referenceCostNote(job);
  return {
    job_id: job.id, status: job.status, model: job.model, flow_id: job.flow_id,
    ...(costNote ? { cost_note: costNote } : {}),
    ...(held ? { held_for_review: true } : { node_id: job.node_id }),
    ...(review ? { review } : {}),
    ...(held && job.status === 'completed' && review?.decision !== 'reject' ? {
      next_step: review?.decision === 'approve' ? 'Retry record_image_review with the same verdict to finish saving.'
        : 'Compare the candidate with every reference using inspect_images(job_id), then record_image_review. Keep unapproved candidates private.',
    } : {}),
    flow_url: `${base}/dashboard/canvas-flow/${job.flow_id}`,
    ...(job.output_ref ? { media_type: job.media_type, ...metadata,
      ...(!held ? { asset_id: job.generation_id, media_url: mediaUrl, attachment: job.attachment } : {}) } : {}),
    ...(job.error_message ? { message: job.error_message } : {}),
    ...(['submitting', 'queued', 'processing'].includes(job.status) ? { poll_after_seconds: 10 } : {}),
  };
}

// Keep the originals in the graph. Provider-specific resized copies and signed
// URLs are transient. All variants can share the same source nodes.
function graphWithJob(flow: FlowRow, job: Job, operation: Operation, input: RunInput) {
  const { sourceRef, endFrameRef, referenceRefs, videoReferenceRefs } = savedInputs(job);
  const nodes = [...flow.flow_data.nodes], edges = [...flow.flow_data.edges];
  const x = nodes.reduce((right, node) => Math.max(right, node.position.x), -400) + 400;
  let added = 0;
  function connect(ref: string, kind: Kind, selector: MediaReference, targetHandle: string) {
    const source = selector.source;
    let node = source?.flow_id === flow.id ? nodes.find(n => n.id === source.node_id
      && mcpSourceHandle(n.type, kind, source.index) && getMcpNodeMedia(n, kind)[source.index ?? 0] === ref) : undefined;
    const nodeType = kind === 'image' ? 'imageInputNode' : 'videoInputNode';
    const field = kind === 'image' ? 'imageUrl' : 'videoUrl';
    const used = (id: string) => edges.some(e => e.target === job.node_id && e.source === id && e.targetHandle === targetHandle);
    if (!node || used(node.id)) node = nodes.find(n => n.type === nodeType && n.data[field] === ref && !used(n.id));
    if (!node) {
      node = { id: `mcp-input-${job.id}-${added}`, type: nodeType, position: { x, y: 80 + 530 * added },
        data: { label: added || !sourceRef ? 'Reference' : 'Source', [field]: ref } };
      added++;
      nodes.push(node);
    }
    edges.push({ id: `mcp-edge-${job.id}-${edges.length}`, source: node.id, target: job.node_id,
      sourceHandle: mcpSourceHandle(node.type, kind, source?.index)!, targetHandle });
  }
  if (sourceRef && operation.inputKind && operation.targetHandle) connect(sourceRef, operation.inputKind, input, operation.targetHandle);
  if (endFrameRef && 'end_frame' in input && input.end_frame) connect(endFrameRef, 'image', input.end_frame, 'end_frame');
  referenceRefs.forEach((ref, i) => connect(ref, 'image', input.reference_images![i],
    job.media_type === 'image' ? `ref_${i + (sourceRef ? 1 : 0)}` : 'reference_images'));
  videoReferenceRefs.forEach((ref, i) => connect(ref, 'video', (input as ProcessVideoInput).reference_videos![i], 'reference_videos'));
  const nodeData = { ...operation.nodeData, label: input.label ?? `${job.media_type === 'image' ? 'Image' : 'Video'} ${input.operation.replaceAll('_', ' ')}`,
    generationRunId: job.id, mcpJobId: job.id,
    ...(sourceRef && operation.inputKind === 'image' ? { inputImageUrl: sourceRef } : {}),
    ...(operation.nodeType === 'imageGenNode' ? { inputImageUrls: sourceRef ? [sourceRef, ...referenceRefs] : referenceRefs } : {}),
    ...(sourceRef && operation.nodeType === 'videoGenNode' ? { startFrameUrl: sourceRef } : {}),
    ...(endFrameRef ? { endFrameUrl: endFrameRef } : {}),
  };
  nodes.push({ id: job.node_id, type: operation.nodeType, position: { x: added ? x + 400 : x, y: 80 }, data: nodeData as FlowNode['data'] });
  if (nodes.length > mcpNodeLimit(nodes) || edges.length > MCP_MAX_EDGES) throw new McpMediaError('This flow is too large for another MCP media operation.');
  return { nodes, edges };
}

function checkReviewClient(flow: FlowRow, job: Job) {
  if (job.parameters.review_before_save && (!flow.client_id || flow.client_id !== job.parameters.reviewClient)) {
    throw new McpMediaError('The flow client changed since generation. Restore the original client before publishing.', 409);
  }
}

/** New output nodes preserve source assets. CAS prevents losing simultaneous canvas edits. */
async function appendJobNodes(actor: McpMediaActor, job: Job, operation: Operation, input: RunInput) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const flow = await ownedFlow(actor, job.flow_id);
    checkReviewClient(flow, job);
    if (flow.flow_data.nodes.some(node => node.id === job.node_id)) return;
    const { nodes, edges } = graphWithJob(flow, job, operation, input);
    const write = actor.supabase.from('flows').update({ flow_data: { ...flow.flow_data, _mcp: graphMetadata(flow.flow_data), nodes, edges }, lifecycle_state: 'active', updated_at: revision(flow.updated_at) })
      .eq('id', flow.id).eq('user_id', actor.userId).eq('updated_at', flow.updated_at);
    if (job.parameters.review_before_save) write.eq('client_id', flow.client_id);
    const { data, error } = await write.select('id');
    requireSaved(error, 'save the operation node');
    if (data?.length) return;
  }
  throw new McpMediaError('The flow changed repeatedly. Retry with the same request_id.', 409);
}

async function attachResult(actor: McpMediaActor, job: Job, outputRef: string | null, failure?: string): Promise<string> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const flow = await ownedFlow(actor, job.flow_id);
    checkReviewClient(flow, job);
    const node = flow.flow_data.nodes.find(candidate => candidate.id === job.node_id);
    if (!node) return 'node_removed';
    if (node.data.mcpJobId !== job.id || node.data.generationRunId !== job.id) return 'node_changed';
    const data = { ...node.data, status: failure ? 'error' : 'completed', ...(failure ? { errorMessage: failure } : {}) } as Record<string, unknown>;
    delete data.pendingRequestId; delete data.pendingRequests; delete data.pendingEndpoint;
    if (outputRef) {
      delete data.errorMessage;
      if (node.type === 'imageGenNode') Object.assign(data, { generatedImages: [outputRef], generationSlots: [outputRef], generationHistory: [[outputRef]], generationPromptHistory: [{ prompt: job.parameters.prompt ?? '', promptTags: [] }] });
      else if (node.type === 'videoGenNode' || node.type === 'referenceVideoNode') Object.assign(data, { videoUrl: outputRef, videoHistory: [outputRef], generationPromptHistory: [{ prompt: job.parameters.prompt ?? '', promptTags: [] }] });
      else if (node.type === 'videoUpscaleNode') data.videoUrl = outputRef;
      else data[job.media_type === 'image' ? 'outputImageUrl' : 'outputVideoUrl'] = outputRef;
    }
    const nodes = flow.flow_data.nodes.map(candidate => candidate.id === node.id ? { ...candidate, data } : candidate);
    const write = actor.supabase.from('flows').update({ flow_data: { ...flow.flow_data, _mcp: graphMetadata(flow.flow_data), nodes }, updated_at: revision(flow.updated_at) })
      .eq('id', flow.id).eq('user_id', actor.userId).eq('updated_at', flow.updated_at);
    if (job.parameters.review_before_save) write.eq('client_id', flow.client_id);
    const { data: saved, error } = await write.select('id');
    requireSaved(error, 'attach the media result');
    if (saved?.length) return 'attached';
  }
  throw new McpMediaError('The result is saved; the flow is busy. Check this job again to attach it.', 409);
}

async function resolveInputs(actor: McpMediaActor, kind: Kind, input: RunInput): Promise<Inputs> {
  const resolve = async (selector: MediaReference, expected: Kind) => {
    const asset = await resolveMcpAsset(actor, selector);
    if (asset.mediaType !== expected) throw new McpMediaError(`A selected file must be an ${expected === 'image' ? 'image' : 'uploaded video'}.`);
    return asset.ref;
  };
  const sourceRef = input.asset_id || input.source || input.upload_id
    ? await resolve(input, kind === 'image' || input.operation === 'generate' ? 'image' : 'video') : undefined;
  const endFrameRef = 'end_frame' in input && input.end_frame ? await resolve(input.end_frame, 'image') : undefined;
  const group = async (items: MediaReference[] = [], type: Kind) => {
    const refs: string[] = [];
    for (let i = 0; i < items.length; i += 4) refs.push(...await Promise.all(items.slice(i, i + 4).map(item => resolve(item, type))));
    return refs;
  };
  const referenceRefs = await group(input.reference_images, 'image');
  const videoReferenceRefs = await group((input as ProcessVideoInput).reference_videos, 'video');
  const qaReferenceRefs = await group((input as ProcessImageInput).qa_reference_images, 'image');
  return { sourceRef, endFrameRef, referenceRefs, videoReferenceRefs, qaReferenceRefs };
}

function generationFields(job: Job) {
  const { sourceRef, endFrameRef, referenceRefs } = savedInputs(job);
  const images = sourceRef && (job.media_type === 'image' || job.operation === 'generate') ? [sourceRef, ...referenceRefs] : [...referenceRefs];
  if (endFrameRef) images.push(endFrameRef);
  // QA-only product originals and review notes stay in the private MCP job.
  const parameters = { ...job.parameters };
  for (const key of ['qaReferenceRefs', 'qa_reference_images', 'review', 'reviewClient', 'billing', 'outputMetadata']) delete parameters[key];
  return { id: job.generation_id, user_id: job.user_id, source_type: 'canvas', source_id: job.flow_id, node_id: job.node_id,
    model: job.model, prompt: job.parameters.prompt ?? '', parameters, reference_image_urls: images, media_type: job.media_type };
}

function variantKey(requestId: string, index: number) {
  if (index === 0) return requestId;
  const hex = createHash('sha256').update(`glide:mcp:variant:${requestId.toLowerCase()}:${index}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Keep Glide's history fields in their native units. Never persist signed provider URLs.
function generationHistory({ model, input: payload }: Operation, input: RunInput, inputs: Inputs) {
  const seedance26 = isSeedance26(model);
  const aspectRatio = seedance26 && inputs.sourceRef ? 'auto'
    : model === 'happy-wan-prime' && (inputs.sourceRef || inputs.endFrameRef) ? 'adaptive' : input.aspect_ratio;
  if (usesStyleReferences(model) || model === 'seedream-5') return { aspectRatio };
  if (model === 'muse-image-2-0' || model === 'gpt-image-2-6') return {
    aspectRatio, outputFormat: payload.output_format,
    ...(model === 'gpt-image-2-6' ? { quality: payload.quality } : {}),
    ...(payload.output_format === 'gif' ? { frameCount: payload.frame_count, frameDurationMs: payload.frame_duration_ms } : {}),
  };
  if (seedance26 || isWanPrime(model) || ['kling-4', 'veo-3-1', 'minimax-h3', 'minimax-h3-max'].includes(model)) return {
    aspectRatio, duration: (input as ProcessVideoInput).duration_seconds, resolution: payload.resolution,
    ...(model === 'veo-3-1' || seedance26 ? { generateAudio: payload.generate_audio } : {}),
    ...(isWanPrime(model) ? { generateAudio: payload.audio } : {}),
    ...(input.operation === 'reference' ? { generationMode: 'reference-to-video', referenceVideoUrls: inputs.videoReferenceRefs } : {}),
  };
  return {};
}

async function submit(actor: McpMediaActor, kind: Kind, input: RunInput, index: number, firstJob?: Job): Promise<Job> {
  const requestKey = variantKey(input.request_id, index);
  const hash = mediaRequestHash(kind, input);
  const { data: previous, error: previousError } = await actor.supabase.from('mcp_jobs').select('*').eq('user_id', actor.userId).eq('request_key', requestKey).maybeSingle();
  requireSaved(previousError, 'check the request');
  if (previous) {
    if (previous.request_hash !== hash) throw new McpMediaError('This request_id was already used for different input.', 409);
    return previous as Job;
  }
  const flow = await ownedFlow(actor, input.flow_id);
  if (!flow.client_id) throw new McpMediaError('Choose a client for this flow before generating.', 409);
  if (flow.is_gcs_only) throw new McpMediaError('MCP background jobs are not available for GCS-only flows because their provider output expires after 60 seconds. Use a standard flow.', 409);
  await assertDailyBudget(actor.userId);
  const inputs = firstJob ? savedInputs(firstJob) : await resolveInputs(actor, kind, input);
  const sign = (ref: string) => getSignedReadUrl(ref.slice(4));
  const sourceUrl = inputs.sourceRef ? await sign(inputs.sourceRef) : undefined;
  const referenceUrls = await Promise.all(inputs.referenceRefs.map(sign));
  const operation = kind === 'image' ? buildMcpImageOperation(input as ProcessImageInput, sourceUrl, referenceUrls)
    : buildMcpVideoOperation(input as ProcessVideoInput, sourceUrl, referenceUrls, await Promise.all(inputs.videoReferenceRefs.map(sign)),
      inputs.endFrameRef ? await sign(inputs.endFrameRef) : undefined);
  // A retry with no explicit model can outlive the original generation default.
  if (firstJob && firstJob.model !== operation.model) {
    throw new McpMediaError('The original model is no longer the default. No further variants were submitted. Choose a model for a new request.', 409);
  }
  const history = generationHistory(operation, input, inputs);
  const hold = kind === 'image' && ((input as ProcessImageInput).review_before_save || inputs.qaReferenceRefs.length > 0);
  const jobId = randomUUID();
  const job = {
    id: jobId, user_id: actor.userId, request_key: requestKey, request_hash: hash, flow_id: input.flow_id,
    node_id: `mcp-${jobId}`, generation_id: jobId, media_type: kind, operation: input.operation,
    endpoint: operation.endpoint, model: operation.model, parameters: { ...input, ...inputs, ...history, variantIndex: index, ...(hold ? { review_before_save: true, reviewClient: flow.client_id } : {}),
      generationRunId: jobId, mcpJobId: jobId, endpoint: operation.endpoint },
    status: 'submitting', provider_request_id: null, error_message: null, output_ref: null, attachment: null,
    lease_token: null, lease_expires_at: null, created_at: now(), updated_at: now(),
  } as Job;
  // Validate capacity before spending, including when publication is deferred for QA.
  const planned = graphWithJob(flow, job, operation, input);
  const remaining = (input.variant_count ?? 1) - index - 1;
  if (planned.nodes.length + remaining > mcpNodeLimit(planned.nodes)
    || planned.edges.length + remaining * (planned.edges.length - flow.flow_data.edges.length) > MCP_MAX_EDGES) {
    throw new McpMediaError('There is not enough room in this flow for the requested variants. Choose a smaller batch or a new flow.');
  }
  const { error: createError } = await actor.supabase.from('mcp_jobs').insert(job);
  if (createError?.code === '23505') {
    const { data, error } = await actor.supabase.from('mcp_jobs').select('*').eq('user_id', actor.userId).eq('request_key', requestKey).single();
    requireSaved(error, 'recover the existing request');
    if (!data || data.request_hash !== hash) throw new McpMediaError('This request_id was already used for different input.', 409);
    return data as Job;
  }
  requireSaved(createError, 'reserve the request');
  let providerAttempted = false;
  let providerId: string | undefined;
  try {
    if (!hold) {
      await appendJobNodes(actor, job, operation, input);
      const { error: generationError } = await actor.supabase.from('generations').insert({
        ...generationFields(job), media_url: '', status: 'processing',
      });
      requireSaved(generationError, 'save the generation');
    }
    const headers = await getFalStorageHeaders({ userId: actor.userId, sourceType: 'canvas', sourceId: job.flow_id });
    // Recheck after the storage-mode race. Immediate-expiry output cannot use the worker.
    if (headers?.['X-Fal-Object-Lifecycle-Preference']) throw new McpMediaError('This flow switched to GCS-only mode. Use a standard flow for MCP jobs.', 409);
    providerAttempted = true;
    const provider = await submitBudgetedFal(actor.userId, job.endpoint, { input: operation.input, headers,
      usage: { sourceType: 'canvas', sourceId: job.flow_id, nodeId: job.node_id, operation: operation.usage } });
    providerId = provider.request_id;
    // Provider submission is never repeated, including after a database timeout.
    let saved = false;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      const { error } = await actor.supabase.from('mcp_jobs').update({ provider_request_id: providerId, status: 'queued', updated_at: now() }).eq('id', job.id).eq('user_id', actor.userId);
      saved = !error;
    }
    if (!saved) throw new McpMediaError('The provider accepted this job, but its status could not be saved.', 503);
    if (!hold) {
      const { error } = await actor.supabase.from('generations').update({ fal_request_id: providerId }).eq('id', job.id).eq('user_id', actor.userId);
      requireSaved(error, 'link the provider result');
    }
    return { ...job, provider_request_id: providerId, status: 'queued' };
  } catch (error) {
    const definitelyNotSubmitted = !providerAttempted || (error as { submitted?: boolean })?.submitted === false
      || (!providerId && error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408);
    const status: Status = providerId ? 'queued' : definitelyNotSubmitted ? 'failed' : 'submission_unknown';
    const safeMessage = error instanceof McpMediaError || (error instanceof Error && 'status' in error && error.status === 402)
      ? error.message : 'Could not submit media work. Check the file and model requirements before starting a new request.';
    const message = definitelyNotSubmitted ? safeMessage
      : providerId ? 'The provider accepted this job. Check this job again; do not submit another operation.'
      : 'Provider submission could not be confirmed. This request will not be submitted again automatically. Contact a Glide administrator to reconcile it before creating another request.';
    const { error: saveError } = await actor.supabase.from('mcp_jobs').update({ status, error_message: message, ...(providerId ? { provider_request_id: providerId } : {}), updated_at: now() }).eq('id', job.id).eq('user_id', actor.userId);
    if (saveError) throw new McpMediaError(`Job ${job.id} needs reconciliation. Retry only with the same request_id.`, 503);
    if (status === 'failed' && !hold) {
      await actor.supabase.from('generations').update({ status: 'failed', error_message: message }).eq('id', job.id).eq('user_id', actor.userId);
      try { await attachResult(actor, job, null, message); } catch { /* The persisted job remains authoritative. */ }
    }
    return { ...job, status, error_message: message, provider_request_id: providerId ?? null };
  }
}

// The first request key binds the whole batch, including count and model. Each
// subsequent variant has a stable key and its own budget reservation and lease.
async function runVariants(actor: McpMediaActor, kind: Kind, input: RunInput) {
  const count = input.variant_count ?? 1;
  const jobs: Job[] = [];
  let message: string | undefined;
  for (let index = 0; index < count; index++) {
    try {
      const job = await submit(actor, kind, input, index, jobs[0]);
      jobs.push(job);
      if (['submitting', 'submission_unknown', 'failed'].includes(job.status)) break;
    } catch (error) {
      if (!jobs.length) throw error;
      message = error instanceof Error && 'status' in error && Number(error.status) < 500
        ? error.message : 'Could not confirm the next variant. Retry with the same request_id only.';
      break;
    }
  }
  if (count === 1) return jobReply(jobs[0]);
  // A variant can fail during polling after later variants have been accepted.
  // Return their IDs on replay without starting any additional work.
  if (jobs.length < count) {
    const keys = Array.from({ length: count - jobs.length }, (_, i) => variantKey(input.request_id, jobs.length + i));
    const { data, error } = await actor.supabase.from('mcp_jobs').select('*')
      .eq('user_id', actor.userId).eq('request_hash', jobs[0].request_hash).in('request_key', keys);
    if (error) message = 'Could not confirm later jobs. Retry with the same request_id only.';
    else for (const key of keys) {
      const existing = data?.find(job => job.request_key === key);
      if (existing) jobs.push(existing as Job);
    }
  }
  return { requested_variants: count, jobs: await Promise.all(jobs.map(jobReply)),
    ...(jobs.length < count ? { partial: true, message: message ?? 'Stopped at an incomplete or failed submission. Check each job before continuing. Do not resubmit with a new request_id.' } : {}) };
}

export async function processMcpImage(actor: McpMediaActor, input: unknown) { return runVariants(actor, 'image', ProcessImageInputSchema.parse(input)); }
export async function processMcpVideo(actor: McpMediaActor, input: unknown) { return runVariants(actor, 'video', ProcessVideoInputSchema.parse(input)); }

function resultAsset(data: Record<string, unknown>, kind: Kind): { url: string; width?: number; height?: number; duration?: number } {
  const candidate = kind === 'video' ? data.video ?? data.output_video : (Array.isArray(data.images) ? data.images[0] : undefined) ?? data.image ?? data.output_image ?? data.upscaled_image ?? data.output;
  if (!candidate || typeof candidate !== 'object' || typeof (candidate as { url?: unknown }).url !== 'string') throw new McpMediaError('The provider returned no output media.', 502);
  const asset = candidate as { url: string; width?: number; height?: number; duration?: number };
  const url = new URL(asset.url);
  // These URLs come from the authenticated provider response. Block private URL schemes and redirect hops.
  if (url.protocol !== 'https:' || url.username || url.password || !(url.hostname === 'fal.media' || url.hostname.endsWith('.fal.media') || url.hostname.endsWith('.fal.run'))) {
    throw new McpMediaError('The provider returned an unsupported media host.', 502);
  }
  return asset;
}

async function downloadOutput(url: string, kind: Kind, model: string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!response.ok || !response.body) throw new McpMediaError('The output is not ready to download. Check this job again.', 503);
  const maxBytes = kind === 'video' ? 256 * 1024 * 1024 : 100 * 1024 * 1024;
  if (Number(response.headers.get('content-length')) > maxBytes) throw new McpMediaError('The provider output exceeds the MCP download limit.', 413);
  const chunks: Uint8Array[] = []; let length = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new McpMediaError('The provider output exceeds the MCP download limit.', 413);
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const buffer = Buffer.concat(chunks);
  const rawType = (response.headers.get('content-type') ?? '').split(';')[0];
  let contentType = kind === 'video' ? 'video/mp4' : ['image/png', 'image/jpeg', 'image/webp'].includes(rawType) ? rawType : 'image/png';
  // Some results arrive as application/octet-stream. Preserve the actual bytes and file type.
  if (model === 'gpt-image-2-6' || model === 'muse-image-2-0' || usesStyleReferences(model)) {
    const signature = buffer.toString('ascii', 0, 6);
    if (signature === 'GIF87a' || signature === 'GIF89a') contentType = 'image/gif';
    else if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) contentType = 'image/jpeg';
    else if (model !== 'gpt-image-2-6' && signature.startsWith('RIFF') && buffer.toString('ascii', 8, 12) === 'WEBP') contentType = 'image/webp';
  }
  const extension = kind === 'video' ? 'mp4' : contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1];
  return { buffer, contentType, extension };
}

async function pollJob(actor: McpMediaActor, job: Job): Promise<Job> {
  if (!['queued', 'processing'].includes(job.status) || !job.provider_request_id) return job;
  if (job.lease_expires_at && Date.parse(job.lease_expires_at) > Date.now()) return job;
  const leaseToken = randomUUID();
  const { data: claimed, error: claimError } = await actor.supabase.from('mcp_jobs').update({ lease_token: leaseToken, lease_expires_at: new Date(Date.now() + 5 * 60_000).toISOString(), updated_at: revision(job.updated_at) })
    .eq('id', job.id).eq('user_id', actor.userId).eq('updated_at', job.updated_at).in('status', ['queued', 'processing']).select('*');
  requireSaved(claimError, 'check the job');
  if (!claimed?.length) return loadJob(actor, job.id);
  job = claimed[0] as Job;
  const held = job.parameters.review_before_save === true;
  try {
    // Review candidates exist only in private mcp_jobs + storage. Neither the
    // web pending-job reconciler nor the gallery can publish them accidentally.
    const { data: generation, error } = held ? { data: {}, error: null }
      : await actor.supabase.from('generations').select('id,status,media_url,parameters,width,height,duration_seconds').eq('id', job.generation_id).eq('user_id', actor.userId).maybeSingle();
    requireSaved(error, 'load the generation');
    if (!generation) throw new McpMediaError('The generation record was removed.', 404);
    let outputRef = generation.status === 'completed' ? generation.media_url as string : null;
    let outputMetadata: Record<string, number> = Object.fromEntries((['width', 'height', 'duration_seconds'] as const).flatMap(key =>
      typeof generation[key] === 'number' && generation[key] > 0 ? [[key, generation[key]]] : []));
    if (!outputRef) {
      const status = await fal.queue.status(job.endpoint, { requestId: job.provider_request_id!, logs: false });
      if (['FAILED', 'ERROR', 'CANCELLED', 'CANCELED'].includes(status.status)) throw new McpMediaError('The provider could not complete this job.', 422, 'provider_failed');
      if (status.status !== 'COMPLETED') {
        const { error: updateError } = await actor.supabase.from('mcp_jobs').update({ status: status.status === 'IN_QUEUE' ? 'queued' : 'processing', error_message: null })
          .eq('id', job.id).eq('user_id', actor.userId).eq('lease_token', leaseToken);
        requireSaved(updateError, 'save job status');
        return loadJob(actor, job.id);
      }
      const result = await fetchFalQueueResult<Record<string, unknown>>(status.response_url, job.provider_request_id!);
      const asset = resultAsset(result.data, job.media_type);
      const download = await downloadOutput(asset.url, job.media_type, job.model);
      outputRef = await uploadMediaToGCS(download.buffer, `${actor.userId}/${job.generation_id}.${download.extension}`, download.contentType);
      const billing = await getFalBillingColumns(job.endpoint, result.billableUnits);
      const dimensions = Object.fromEntries(['width', 'height'].flatMap(key => {
        const value = asset[key as 'width' | 'height']; return typeof value === 'number' && Number.isFinite(value) && value > 0 ? [[key, value]] : [];
      }));
      const duration = typeof asset.duration === 'number' && Number.isFinite(asset.duration) && asset.duration > 0 ? asset.duration
        : job.media_type === 'video' && ['generate', 'reference'].includes(job.operation) ? Number(job.parameters.duration_seconds)
        : job.media_type === 'video' && job.operation === 'outpaint' ? Number(job.parameters.source_duration_seconds) : undefined;
      outputMetadata = { ...dimensions, ...(duration && Number.isFinite(duration) ? { duration_seconds: duration } : {}) };
      if (held) {
        const { error: holdError } = await actor.supabase.from('mcp_jobs').update({
          status: 'completed', output_ref: outputRef, error_message: null, updated_at: revision(job.updated_at),
          parameters: { ...job.parameters, billing, outputMetadata },
        }).eq('id', job.id).eq('user_id', actor.userId).eq('lease_token', leaseToken);
        requireSaved(holdError, 'hold the result for review');
        return loadJob(actor, job.id);
      }
      const { error: updateError } = await actor.supabase.from('generations').update({ status: 'completed', media_url: outputRef,
        fal_request_id: job.provider_request_id, parameters: mergeFalBillingParameters(generationFields(job).parameters, billing), ...billing, ...outputMetadata })
        .eq('id', job.generation_id).eq('user_id', actor.userId);
      requireSaved(updateError, 'save completed media');
    }
    const attachment = await attachResult(actor, job, outputRef);
    const { error: finishError } = await actor.supabase.from('mcp_jobs').update({ status: 'completed', output_ref: outputRef, attachment, error_message: null, parameters: { ...job.parameters, outputMetadata } })
      .eq('id', job.id).eq('user_id', actor.userId).eq('lease_token', leaseToken);
    requireSaved(finishError, 'finish the job');
    return loadJob(actor, job.id);
  } catch (error) {
    const providerFailed = isTerminalFalError(error) || (error instanceof McpMediaError && error.code === 'provider_failed');
    const terminal = (error instanceof McpMediaError && [404, 413, 422, 502].includes(error.status)) || providerFailed;
    const message = terminal ? 'The provider could not produce a supported output. The original asset is unchanged.' : 'The result could not be checked or saved yet. Retry get_job; do not submit another operation.';
    if (terminal) {
      // Local download/format limits do not mean inference failed or release its charge.
      if (providerFailed) await settleFalBudget(job.provider_request_id!, null, true);
      if (!held) {
        const { error: generationError } = await actor.supabase.from('generations').update({ status: 'failed', error_message: message }).eq('id', job.generation_id).eq('user_id', actor.userId);
        requireSaved(generationError, 'save the failed generation');
        await attachResult(actor, job, null, message);
      }
    }
    const { error: updateError } = await actor.supabase.from('mcp_jobs').update({ ...(terminal ? { status: 'failed' } : {}), error_message: message })
      .eq('id', job.id).eq('user_id', actor.userId).eq('lease_token', leaseToken);
    requireSaved(updateError, 'save job status');
    return loadJob(actor, job.id);
  } finally {
    await actor.supabase.from('mcp_jobs').update({ lease_token: null, lease_expires_at: null, updated_at: now() }).eq('id', job.id).eq('user_id', actor.userId).eq('lease_token', leaseToken);
  }
}

/** A signed provider callback can recover the request ID even when the submit
 * response or our process was lost. Recover identity only; never submit again. */
async function recoverSubmission(actor: McpMediaActor, job: Job): Promise<Job> {
  if (!['submitting', 'submission_unknown'].includes(job.status)) return job;
  if (job.status === 'submitting' && Date.parse(job.created_at) > Date.now() - 10 * 60_000) return job;
  const { data: ledger, error } = await actor.supabase.from('daily_budget_ledger').select('provider_request_id')
    .eq('user_id', actor.userId).eq('source_type', 'canvas').eq('source_id', job.flow_id).eq('node_id', job.node_id)
    .eq('endpoint', job.endpoint).not('provider_request_id', 'is', null).limit(2);
  requireSaved(error, 'reconcile the provider submission');
  const ids = [...new Set((ledger ?? []).map(row => row.provider_request_id as string))];
  if (ids.length === 1) {
    const { error: updateError } = await actor.supabase.from('mcp_jobs').update({ status: 'queued', provider_request_id: ids[0], error_message: null, updated_at: now() })
      .eq('id', job.id).eq('user_id', actor.userId).eq('updated_at', job.updated_at).in('status', ['submitting', 'submission_unknown']);
    requireSaved(updateError, 'recover the provider submission');
    if (!job.parameters.review_before_save) await actor.supabase.from('generations').update({ fal_request_id: ids[0] }).eq('id', job.generation_id).eq('user_id', actor.userId);
  } else {
    await actor.supabase.from('mcp_jobs').update({ status: 'submission_unknown', error_message: 'Submission is unconfirmed. An administrator must reconcile provider usage before creating another request.', updated_at: now() })
      .eq('id', job.id).eq('user_id', actor.userId).eq('updated_at', job.updated_at);
  }
  return loadJob(actor, job.id);
}

export async function getMcpJob(actor: McpMediaActor, raw: unknown) {
  const { job_id } = GetJobInputSchema.parse(raw);
  return jobReply(await pollJob(actor, await recoverSubmission(actor, await loadJob(actor, job_id))));
}

// Approval is durable before the first app-visible write. Publication can be
// resumed after a crash using the same job, with no new provider submission.
export async function recordMcpImageReview(actor: McpMediaActor, raw: unknown) {
  const input = RecordImageReviewInputSchema.parse(raw);
  let job = await loadJob(actor, input.job_id);
  if (job.media_type !== 'image' || !job.parameters.review_before_save || job.status !== 'completed' || !job.output_ref) {
    throw new McpMediaError('Choose a completed image job held for review.', 409);
  }
  const { sourceRef, referenceRefs, qaReferenceRefs } = savedInputs(job);
  const existing = job.parameters.review as ImageReview | undefined;
  if (existing && existing.decision !== 'needs_review') {
    if (existing.decision !== input.decision) throw new McpMediaError('This image already has a final review decision.', 409);
    if (job.parameters.published || existing.decision === 'reject') return jobReply(job);
  } else {
    const review = validateImageReview(actor.userId, input, Number(Boolean(sourceRef)) + referenceRefs.length + qaReferenceRefs.length,
      qaReferenceRefs.length > 0);
    if (review.decision === 'approve') checkReviewClient(await ownedFlow(actor, job.flow_id), job);
    const { data: reviewed, error } = await actor.supabase.from('mcp_jobs').update({
      parameters: { ...job.parameters, review }, updated_at: revision(job.updated_at),
    }).eq('id', job.id).eq('user_id', actor.userId).eq('updated_at', job.updated_at).select('*').maybeSingle();
    requireSaved(error, 'record the image review');
    if (!reviewed) throw new McpMediaError('The review changed. Check get_job before retrying.', 409, 'review_conflict');
    job = reviewed as Job;
    if (review.decision !== 'approve') return jobReply(job);
  }
  const original = job.parameters as unknown as ProcessImageInput;
  const operation = buildMcpImageOperation(original, sourceRef, referenceRefs);
  await appendJobNodes(actor, job, operation, original);
  checkReviewClient(await ownedFlow(actor, job.flow_id), job);
  const fields = generationFields(job);
  const billing = job.parameters.billing as Awaited<ReturnType<typeof getFalBillingColumns>>;
  const { error } = await actor.supabase.from('generations').insert({
    ...fields, media_url: job.output_ref, status: 'completed', fal_request_id: job.provider_request_id,
    created_at: job.created_at, parameters: mergeFalBillingParameters(fields.parameters, billing),
    ...billing, ...(job.parameters.outputMetadata as Record<string, number>),
  });
  if (error?.code === '23505') {
    const { data: saved, error: readError } = await actor.supabase.from('generations').select('id')
      .eq('id', job.generation_id).eq('user_id', actor.userId).eq('media_url', job.output_ref).eq('status', 'completed').maybeSingle();
    if (readError || !saved) throw new McpMediaError('Could not verify the existing result.', 409);
  } else requireSaved(error, 'save the approved generation');
  const attachment = await attachResult(actor, job, job.output_ref);
  const { error: finishError } = await actor.supabase.from('mcp_jobs').update({
    attachment, parameters: { ...job.parameters, published: true }, updated_at: revision(job.updated_at),
  }).eq('id', job.id).eq('user_id', actor.userId);
  requireSaved(finishError, 'finish saving the approved result');
  return jobReply(await loadJob(actor, job.id));
}

/** Scheduler supplies a trusted server identity. No request cookie or Claude session is required. */
export async function processPendingMcpJobs(limit = 10) {
  const supabase = createAdminClient();
  const { data: jobs, error } = await supabase.from('mcp_jobs').select('*').in('status', ['queued', 'processing', 'submitting', 'submission_unknown'])
    .order('updated_at', { ascending: true }).limit(Math.max(1, Math.min(20, limit)));
  requireSaved(error, 'load pending MCP jobs');
  const results: { job_id: string; status: string }[] = [];
  for (const row of jobs ?? []) {
    let job = row as Job;
    const { data: identity, error: identityError } = await supabase.auth.admin.getUserById(job.user_id);
    const { data: profile, error: profileError } = await supabase.from('profiles').select('approved').eq('id', job.user_id).maybeSingle();
    const bannedUntil = (identity.user as { banned_until?: string } | null)?.banned_until;
    if (identityError || profileError || !identity.user?.email_confirmed_at || !identity.user.email?.toLowerCase().endsWith('@within.co') || !profile?.approved
      || (bannedUntil && Date.parse(bannedUntil) > Date.now())) {
      // Rotate suspended work behind other jobs so a batch of revoked accounts
      // cannot starve active users. This does not perform provider work.
      await supabase.from('mcp_jobs').update({ updated_at: now() }).eq('id', job.id).eq('updated_at', job.updated_at);
      results.push({ job_id: job.id, status: 'account_unavailable' }); continue;
    }
    try {
      job = await recoverSubmission({ userId: job.user_id, supabase }, job);
      if (job.status === 'submitting') {
        await supabase.from('mcp_jobs').update({ updated_at: now() }).eq('id', job.id).eq('updated_at', job.updated_at);
      }
      const completed = await pollJob({ userId: job.user_id, supabase }, job);
      results.push({ job_id: job.id, status: completed.status });
    } catch {
      results.push({ job_id: job.id, status: 'retry_pending' });
    }
  }
  return { checked: results.length, jobs: results };
}
