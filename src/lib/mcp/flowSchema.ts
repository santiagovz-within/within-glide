import { z } from 'zod';
import { MODELS } from '@/lib/api/models';
import { HAPPY_WAN_PROMPT_LIMIT, REFERENCE_VIDEO_MODELS, referenceDurationOptions, supportsVideoHdr } from '@/lib/api/referenceVideo';
import { getVideoGenerationSettings } from '@/lib/videoGenerationSettings';
import { resolveEditedImageUrl } from '@/lib/imageEdits';
import type { FlowData, FlowEdge, FlowNode, NodeData, VideoGenNodeData } from '@/types';

export class McpFlowError extends Error {
  constructor(message: string, public status = 400, public code = 'invalid_input') { super(message); }
}

export const MCP_MAX_NODES = 32;
// A single Happy Wan Prime reference job can connect 50 images and 10 clips.
export const MCP_HAPPY_WAN_REFERENCE_MAX_NODES = 64;
export const MCP_MAX_EDGES = 64;
export const MCP_NODE_TYPES = ['promptNode', 'imageInputNode', 'videoInputNode', 'imageGenNode',
  'videoGenNode', 'referenceVideoNode', 'modifyNode', 'upscaleNode', 'removeBgNode', 'videoUpscaleNode',
  'outputNode', 'galleryOutputNode'] as const;
type SupportedNodeType = typeof MCP_NODE_TYPES[number];

const id = z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/);
const uuid = z.string().uuid();
const position = z.object({ x: z.number().finite().min(-100000).max(100000), y: z.number().finite().min(-100000).max(100000) }).strict();
const settings = z.object({
  label: z.string().max(120).optional(), prompt: z.string().max(HAPPY_WAN_PROMPT_LIMIT).optional(),
  model: z.string().max(80).optional(), aspectRatio: z.string().max(20).optional(),
  resolution: z.string().max(20).optional(), numImages: z.number().int().min(1).max(4).optional(),
  duration: z.number().int().min(1).max(45).optional(), generateAudio: z.boolean().optional(),
  referenceDuration: z.union([z.literal('auto'), z.number().int().min(1).max(45)]).optional(),
  videoResolution: z.enum(['480p', '720p', '1080p', '4k', '480P', '768P', '1080P', '2K']).optional(),
  hdr: z.boolean().optional().describe('Enable HDR only on Happy Wan Prime video nodes with videoResolution set to 4k.'),
  mode: z.enum(['prompt', 'expand']).optional(), scaleFactor: z.number().int().min(2).max(4).optional(),
  upscaleFactor: z.number().int().min(2).max(4).optional(),
  outpaintAspectRatio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4']).optional(),
  outpaintPrompt: z.string().max(4000).optional(),
}).strict();

export const McpAssetSourceSchema = z.object({
  flow_id: uuid, node_id: id, media_type: z.enum(['image', 'video']), index: z.number().int().min(0).max(3).optional(),
}).strict();
export const McpNodeInputSchema = z.object({
  id, type: z.enum(MCP_NODE_TYPES), settings: settings.optional(),
  asset_id: uuid.optional(), source: McpAssetSourceSchema.optional(), upload_id: uuid.optional(), position: position.optional(),
}).strict().superRefine((node, context) => {
  const count = [node.asset_id, node.source, node.upload_id].filter(Boolean).length;
  if (count > 1) context.addIssue({ code: 'custom', message: 'Choose only one of asset_id, upload_id or source.' });
  if (count && !['imageInputNode', 'videoInputNode'].includes(node.type)) {
    context.addIssue({ code: 'custom', message: 'Assets can only be attached to imageInputNode or videoInputNode. Connect other nodes with edges.' });
  }
  const allowed = EDITABLE_SETTINGS[node.type];
  const videoModel = node.type === 'videoGenNode' || node.type === 'referenceVideoNode' ? node.settings?.model : undefined;
  if (node.settings?.hdr && !supportsVideoHdr(videoModel ?? '', node.settings.videoResolution)) {
    context.addIssue({ code: 'custom', message: 'HDR requires Happy Wan Prime with videoResolution set to 4k.' });
  }
  const promptLimit = videoModel === 'happy-wan-prime' ? HAPPY_WAN_PROMPT_LIMIT : videoModel === 'veo-3-1' ? 20_000 : 12_000;
  if ((node.settings?.prompt?.length ?? 0) > promptLimit) {
    context.addIssue({ code: 'custom', message: `This node accepts up to ${promptLimit.toLocaleString('en-US')} prompt characters.` });
  }
  if (videoModel !== 'happy-wan-prime' && (Number(node.settings?.duration) > 30 || Number(node.settings?.referenceDuration) > 30)) {
    context.addIssue({ code: 'custom', message: 'Only Happy Wan Prime nodes support durations over 30 seconds.' });
  }
  for (const key of Object.keys(node.settings ?? {})) {
    if (!allowed.includes(key)) context.addIssue({ code: 'custom', message: `${key} is not editable on ${node.type}.` });
  }
});

export function mcpNodeLimit(nodes: (FlowNode | McpNodeInput)[]) {
  return nodes.some(node => node.type === 'referenceVideoNode'
    && ('data' in node ? node.data?.model : node.settings?.model) === 'happy-wan-prime')
    ? MCP_HAPPY_WAN_REFERENCE_MAX_NODES : MCP_MAX_NODES;
}

const graphNodes = z.array(McpNodeInputSchema).min(1).max(MCP_HAPPY_WAN_REFERENCE_MAX_NODES)
  .refine(nodes => nodes.length <= mcpNodeLimit(nodes), 'Only flows with a Happy Wan Prime reference node can exceed 32 nodes.');
export const McpEdgeInputSchema = z.object({ source: id, target: id, source_handle: id, target_handle: id }).strict();
export const McpContextInputSchema = z.object({ query: z.string().max(100).optional(), limit: z.number().int().min(1).max(30).default(10) }).strict();
export const GetFlowInputSchema = z.object({ flow_id: uuid }).strict();
export const CreateFlowInputSchema = z.object({
  request_id: uuid.describe('A new UUID for each intended new flow; reuse it on retries.'),
  client_id: uuid, title: z.string().trim().min(1).max(160), description: z.string().max(2000).optional(),
  nodes: graphNodes,
  edges: z.array(McpEdgeInputSchema).max(MCP_MAX_EDGES).default([]),
}).strict();
export const UpdateFlowInputSchema = z.object({
  flow_id: uuid, expected_updated_at: z.string().datetime({ offset: true }).describe('Copy updated_at from get_flow; stale edits are rejected.'),
  title: z.string().trim().min(1).max(160).optional(), description: z.string().max(2000).optional(),
  nodes: graphNodes.optional(),
  edges: z.array(McpEdgeInputSchema).max(MCP_MAX_EDGES).optional(),
}).strict().refine(input => input.title !== undefined || input.description !== undefined || input.nodes !== undefined || input.edges !== undefined,
  { message: 'Provide title, description, nodes, or edges to update.' });

export type McpNodeInput = z.infer<typeof McpNodeInputSchema>;
export type McpEdgeInput = z.infer<typeof McpEdgeInputSchema>;
export type McpAssetSource = z.infer<typeof McpAssetSourceSchema>;
export type McpContextInput = z.input<typeof McpContextInputSchema>;
export type CreateFlowInput = z.input<typeof CreateFlowInputSchema>;
export type UpdateFlowInput = z.input<typeof UpdateFlowInputSchema>;

export const EDITABLE_SETTINGS: Record<SupportedNodeType, string[]> = {
  promptNode: ['label', 'prompt'], imageInputNode: ['label'], videoInputNode: ['label'],
  imageGenNode: ['label', 'prompt', 'model', 'aspectRatio', 'resolution', 'numImages'],
  videoGenNode: ['label', 'prompt', 'model', 'aspectRatio', 'duration', 'generateAudio', 'videoResolution', 'hdr'],
  referenceVideoNode: ['label', 'prompt', 'model', 'aspectRatio', 'referenceDuration', 'generateAudio', 'videoResolution', 'hdr'],
  modifyNode: ['label', 'prompt', 'model', 'aspectRatio', 'resolution', 'mode', 'outpaintAspectRatio', 'outpaintPrompt'],
  upscaleNode: ['label', 'model', 'scaleFactor'], removeBgNode: ['label'],
  videoUpscaleNode: ['label', 'upscaleFactor'], outputNode: ['label'], galleryOutputNode: ['label'],
};
const DEFAULTS: Record<SupportedNodeType, Record<string, unknown>> = {
  promptNode: { prompt: '' }, imageInputNode: {}, videoInputNode: {},
  imageGenNode: { model: 'nano-banana-3', aspectRatio: '1:1', resolution: '1K', numImages: 1, status: 'idle' },
  videoGenNode: { model: 'wan-3-prime', aspectRatio: '16:9', duration: 5, status: 'idle' },
  referenceVideoNode: { model: 'seedance-2-5', aspectRatio: '16:9', referenceDuration: 5, videoResolution: '720p', status: 'idle' },
  modifyNode: { model: 'nano-banana-3', mode: 'prompt', aspectRatio: '1:1', resolution: '1K', status: 'idle' },
  upscaleNode: { model: 'seedvr2', scaleFactor: 2, status: 'idle' }, removeBgNode: { status: 'idle' },
  videoUpscaleNode: { upscaleFactor: 2, status: 'idle' }, outputNode: {}, galleryOutputNode: {},
};
type Port = 'text' | 'image' | 'video';
export const MCP_PORTS: Record<SupportedNodeType, { inputs: Record<string, Port | 'media'>; outputs: Record<string, Port> }> = {
  promptNode: { inputs: {}, outputs: { prompt: 'text' } },
  imageInputNode: { inputs: {}, outputs: { image: 'image' } },
  videoInputNode: { inputs: {}, outputs: { video: 'video' } },
  imageGenNode: { inputs: { prompt: 'text', ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`ref_${i}`, 'image' as const])) }, outputs: { image_0: 'image', image_1: 'image', image_2: 'image', image_3: 'image' } },
  videoGenNode: { inputs: { prompt: 'text', start_frame: 'image', end_frame: 'image' }, outputs: { video: 'video' } },
  referenceVideoNode: { inputs: { prompt: 'text', reference_images: 'image', reference_videos: 'video' }, outputs: { video: 'video' } },
  modifyNode: { inputs: { prompt: 'text', image: 'media' }, outputs: { image: 'image', video: 'video' } },
  upscaleNode: { inputs: { image: 'image' }, outputs: { image: 'image' } },
  removeBgNode: { inputs: { image: 'image' }, outputs: { image: 'image' } },
  videoUpscaleNode: { inputs: { video_in: 'video' }, outputs: { video: 'video' } },
  outputNode: { inputs: { image: 'image', video: 'video' }, outputs: {} },
  galleryOutputNode: { inputs: { input: 'media' }, outputs: {} },
};

export function supportedNodeType(value: string): value is SupportedNodeType {
  return (MCP_NODE_TYPES as readonly string[]).includes(value);
}

export function editableNodeSettings(node: FlowNode): Record<string, unknown> {
  const keys = supportedNodeType(node.type) ? EDITABLE_SETTINGS[node.type] : ['label'];
  return Object.fromEntries(keys.flatMap(key => {
    const field = settings.shape[key as keyof typeof settings.shape];
    const result = field.safeParse(node.data[key]);
    return result.success && result.data !== undefined ? [[key, result.data]] : [];
  }));
}

export function buildMcpNode(input: McpNodeInput, previous?: FlowNode): FlowNode {
  if (previous && previous.type !== input.type) throw new McpFlowError('Use a new node ID when changing a node type.');
  const data = { ...DEFAULTS[input.type], ...previous?.data, ...input.settings };
  if ((input.type === 'videoGenNode' || input.type === 'referenceVideoNode') && data.hdr && !supportsVideoHdr(String(data.model), data.videoResolution)) {
    if (input.settings?.hdr) throw new McpFlowError('HDR requires Happy Wan Prime with videoResolution set to 4k.');
    // A model or resolution change must not carry a previous HDR choice into an unsupported job.
    delete data.hdr;
  }
  if (input.type === 'referenceVideoNode') {
    const model = REFERENCE_VIDEO_MODELS.find(option => option.id === data.model);
    if (!previous && input.settings?.referenceDuration === undefined && model?.id === 'veo-3-1') data.referenceDuration = model.defaultDuration;
    if (!previous && (model?.id === 'happy-wan-prime' || (model?.id === 'minimax-h3-max' && input.settings?.videoResolution === undefined))) {
      data.videoResolution = input.settings?.videoResolution ?? settings.shape.videoResolution.parse(model.defaultResolution);
      data.aspectRatio = input.settings?.aspectRatio ?? model.defaultAspectRatio;
    }
    if (!model || !model.aspectRatios.includes(String(data.aspectRatio)) || !model.resolutions.includes(String(data.videoResolution))
      || !referenceDurationOptions(model).includes(data.referenceDuration as number | 'auto')) {
      throw new McpFlowError('Unsupported reference video model, aspect ratio, resolution or duration.');
    }
  }
  const expectedModelType = input.type === 'videoGenNode' ? 'video'
    : input.type === 'upscaleNode' ? 'upscale'
    : ['imageGenNode', 'modifyNode'].includes(input.type) ? 'image' : null;
  if (expectedModelType) {
    const model = MODELS[String(data.model)];
    if (!model || model.provider === 'higgsfield' || model.type !== expectedModelType) throw new McpFlowError(`Unsupported model for ${input.type}. Get available models with get_context.`);
    if (typeof data.aspectRatio === 'string' && model.supportedAspectRatios.length && !model.supportedAspectRatios.includes(data.aspectRatio)) {
      throw new McpFlowError(`Unsupported aspectRatio for ${model.id}.`);
    }
    if (typeof data.resolution === 'string' && model.supportedResolutions.length && !model.supportedResolutions.includes(data.resolution)) {
      throw new McpFlowError(`Unsupported resolution for ${model.id}.`);
    }
    if (input.type === 'imageGenNode' && Number(data.numImages) > model.maxBatchSize) throw new McpFlowError(`This model supports at most ${model.maxBatchSize} images.`);
    if (input.type === 'videoGenNode') {
      const options = getVideoGenerationSettings(data as Partial<VideoGenNodeData>);
      if (input.settings?.duration === undefined && !previous) data.duration = options.duration;
      if (model.id === 'happy-wan-prime' && data.videoResolution === undefined) data.videoResolution = options.resolution;
      if (!options.durations.includes(Number(data.duration))) throw new McpFlowError(`Unsupported duration for ${model.id}. Allowed: ${options.durations.join(', ')} seconds.`);
      if (data.videoResolution !== undefined && !options.resolutions.includes(data.videoResolution as VideoGenNodeData['videoResolution'] & string)) throw new McpFlowError(`Unsupported videoResolution for ${model.id}.`);
      if (data.generateAudio === true && !options.supportsAudio) throw new McpFlowError(`Audio generation is not supported by ${model.id}.`);
    }
  }
  return { ...(previous ?? {}), id: input.id, type: input.type, position: input.position ?? previous?.position ?? { x: 0, y: 0 }, data: data as NodeData };
}

export function getMcpNodeMedia(node: FlowNode, mediaType: 'image' | 'video'): string[] {
  const data = node.data;
  if (mediaType === 'image') {
    if (node.type === 'mediaInputNode' && data.mediaType === 'video') return [];
    if (node.type === 'imageGenNode') {
      // A source index is an actual image_N connector, including empty slots.
      // Filtering holes would silently select the wrong image after a partial failure.
      const slots = Array.isArray(data.generationSlots) && data.generationSlots.length
        && (data.status === 'processing' || data.status === 'error' || (Array.isArray(data.pendingRequests) && data.pendingRequests.length))
        ? data.generationSlots : data.generatedImages;
      return (Array.isArray(slots) ? slots : []).map(value => typeof value === 'string' && value
        ? resolveEditedImageUrl(Array.isArray(data.imageEdits) ? data.imageEdits : undefined, value) : '');
    }
    const field = ['imageInputNode', 'mediaInputNode'].includes(node.type) ? 'imageUrl'
      : ['modifyNode', 'upscaleNode', 'removeBgNode', 'upscaleMediaNode'].includes(node.type) ? 'outputImageUrl'
      : node.type === 'selectNode' ? 'selectedImageUrl'
      : node.type === 'videoToGifNode' ? 'gifUrl'
      : node.type === 'outputNode' && data.mediaType === 'image' ? 'mediaUrl' : null;
    return field && typeof data[field] === 'string'
      ? [resolveEditedImageUrl(Array.isArray(data.imageEdits) ? data.imageEdits : undefined, data[field])] : [];
  }
  const field = ['videoInputNode', 'mediaInputNode', 'videoGenNode', 'referenceVideoNode', 'videoUpscaleNode'].includes(node.type) ? 'videoUrl'
    : ['modifyNode', 'upscaleMediaNode'].includes(node.type) ? 'outputVideoUrl'
    : node.type === 'outputNode' && data.mediaType === 'video' ? 'mediaUrl' : null;
  return field && typeof data[field] === 'string' ? [data[field]] : [];
}

/** Validate actual canvas handles, assign a readable DAG layout, and derive connected input values. */
export function buildMcpGraph(nodes: FlowNode[], inputs: McpEdgeInput[], autoLayout: Set<string> = new Set()): FlowData {
  const nodeLimit = mcpNodeLimit(nodes);
  if (!nodes.length || nodes.length > nodeLimit || inputs.length > MCP_MAX_EDGES) throw new McpFlowError(`This flow supports 1–${nodeLimit} nodes and at most ${MCP_MAX_EDGES} edges.`);
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (byId.size !== nodes.length) throw new McpFlowError('Node IDs must be unique.');
  if (nodes.some(node => !supportedNodeType(node.type))) throw new McpFlowError('This flow contains node types not yet editable through the connector.');
  const usedEdges = new Set<string>();
  const occupied = new Set<string>();
  const edges: FlowEdge[] = inputs.map((input, index) => {
    const source = byId.get(input.source), target = byId.get(input.target);
    if (!source || !target) throw new McpFlowError('Every edge must reference existing nodes.');
    if (source.id === target.id) throw new McpFlowError('A node cannot connect to itself.');
    const sourcePorts = MCP_PORTS[source.type as SupportedNodeType].outputs;
    const targetPorts = MCP_PORTS[target.type as SupportedNodeType].inputs;
    const sourceKind = Object.hasOwn(sourcePorts, input.source_handle) ? sourcePorts[input.source_handle] : undefined;
    const targetKind = Object.hasOwn(targetPorts, input.target_handle) ? targetPorts[input.target_handle] : undefined;
    if (!sourceKind || !targetKind || (sourceKind !== targetKind && !(targetKind === 'media' && sourceKind !== 'text'))) throw new McpFlowError('Incompatible or unknown source/target handles.');
    if (source.type === 'imageGenNode' && Number(input.source_handle.slice(6)) >= Number(source.data.numImages)) throw new McpFlowError('The source image slot is outside this node’s batch.');
    if (target.type === 'imageGenNode' && input.target_handle.startsWith('ref_')
      && Number(input.target_handle.slice(4)) >= (MODELS[String(target.data.model)]?.maxReferenceImages ?? 0)) throw new McpFlowError('This model does not support that reference image port.');
    const signature = `${source.id}:${input.source_handle}:${target.id}:${input.target_handle}`;
    if (usedEdges.has(signature)) throw new McpFlowError('Duplicate edges are not allowed.');
    usedEdges.add(signature);
    const targetKey = `${target.id}:${input.target_handle}`;
    const multiReference = target.type === 'referenceVideoNode' && input.target_handle !== 'prompt';
    if (occupied.has(targetKey) && target.type !== 'galleryOutputNode' && !multiReference) throw new McpFlowError('Each input port accepts one connection.');
    occupied.add(targetKey);
    return { id: `mcp-edge-${index}`, source: input.source, target: input.target, sourceHandle: input.source_handle, targetHandle: input.target_handle, animated: false };
  });
  const depths = new Map<string, number>(), pending = new Set(nodes.map(node => node.id));
  while (pending.size) {
    let progress = false;
    for (const nodeId of pending) {
      const parents = edges.filter(edge => edge.target === nodeId).map(edge => edge.source);
      if (parents.some(parent => pending.has(parent))) continue;
      depths.set(nodeId, parents.length ? Math.max(...parents.map(parent => depths.get(parent) ?? 0)) + 1 : 0);
      pending.delete(nodeId); progress = true;
    }
    if (!progress) throw new McpFlowError('Flow connections cannot contain cycles.');
  }
  for (const node of nodes) {
    if (node.type === 'referenceVideoNode') {
      const model = REFERENCE_VIDEO_MODELS.find(option => option.id === node.data.model);
      const images = edges.filter(edge => edge.target === node.id && edge.targetHandle === 'reference_images').length;
      const videos = edges.filter(edge => edge.target === node.id && edge.targetHandle === 'reference_videos').length;
      if (!model || images > model.maxImages || videos > model.maxVideos || images + videos > model.maxReferences) {
        throw new McpFlowError('Too many references for the selected video model.');
      }
    }
    if (node.type === 'videoGenNode' && occupied.has(`${node.id}:end_frame`)) {
      const video = getVideoGenerationSettings(node.data as Partial<VideoGenNodeData>);
      if (!video.supportsEndFrame) throw new McpFlowError('This video model does not support End Frame input.');
      if (!video.supportsEndFrameOnly && !occupied.has(`${node.id}:start_frame`)) throw new McpFlowError('End Frame requires a Start Frame connection.');
    }
    if (node.type === 'outputNode' && edges.filter(edge => edge.target === node.id).length > 1) throw new McpFlowError('Output nodes accept one media source. Use galleryOutputNode for multiple outputs.');
    if (node.type === 'modifyNode') {
      const incoming = edges.find(edge => edge.target === node.id && edge.targetHandle === 'image');
      const source = incoming && byId.get(incoming.source);
      const kind = source && MCP_PORTS[source.type as SupportedNodeType].outputs[incoming!.sourceHandle!];
      if (kind && edges.some(edge => edge.source === node.id && edge.sourceHandle !== kind)) throw new McpFlowError('Modify output type must match its connected media input.');
    }
  }
  const rowCounts = new Map<number, number>();
  const sorted = [...nodes].sort((a, b) => depths.get(a.id)! - depths.get(b.id)!);
  for (const node of sorted) {
    const depth = depths.get(node.id)!;
    const row = rowCounts.get(depth) ?? 0;
    rowCounts.set(depth, row + 1);
    if (autoLayout.has(node.id)) node.position = { x: depth * 460, y: row * 560 };
    if (['imageGenNode', 'videoGenNode', 'referenceVideoNode', 'modifyNode'].includes(node.type)) node.data.promptConnected = false;
    if (node.type === 'imageGenNode') { node.data.inputImageUrls = []; node.data.imagePortCount = 0; }
    if (node.type === 'videoGenNode') { delete node.data.startFrameUrl; delete node.data.endFrameUrl; }
    if (['modifyNode', 'upscaleNode', 'removeBgNode'].includes(node.type)) delete node.data.inputImageUrl;
    if (node.type === 'outputNode') { delete node.data.mediaUrl; delete node.data.mediaType; }
    for (const edge of edges.filter(candidate => candidate.target === node.id)) {
      const source = byId.get(edge.source)!;
      const kind = MCP_PORTS[source.type as SupportedNodeType].outputs[edge.sourceHandle!];
      if (kind === 'text') { node.data.prompt = source.data.prompt ?? ''; node.data.promptConnected = true; continue; }
      const index = source.type === 'imageGenNode' ? Number(edge.sourceHandle!.slice(6)) : 0;
      const media = getMcpNodeMedia(source, kind)[index];
      if (node.type === 'imageGenNode') {
        const ref = Number(edge.targetHandle!.slice(4));
        (node.data.inputImageUrls as string[])[ref] = media ?? '';
        node.data.imagePortCount = Math.max(Number(node.data.imagePortCount), ref + 1);
      } else if (node.type === 'videoGenNode' && media) node.data[edge.targetHandle === 'start_frame' ? 'startFrameUrl' : 'endFrameUrl'] = media;
      else if (['modifyNode', 'upscaleNode', 'removeBgNode'].includes(node.type) && media && kind === 'image') node.data.inputImageUrl = media;
      else if (node.type === 'outputNode' && media) { node.data.mediaUrl = media; node.data.mediaType = kind; }
    }
  }
  return { nodes, edges, viewport: { x: 0, y: 0, zoom: 0.7 } };
}
