import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Flow, FlowData, FlowNode } from '@/types';
import { MODELS } from '@/lib/api/models';
import { getSignedReadUrl } from '@/lib/gcs';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';
import { validateClient } from '@/lib/flowClients';
import { resolveMcpUpload } from '@/lib/mcp/uploads';
import { MCP_RUN_MODELS } from '@/lib/mcp/mediaSchemas';
import {
  CreateFlowInputSchema, GetFlowInputSchema, McpContextInputSchema, UpdateFlowInputSchema,
  MCP_HAPPY_WAN_REFERENCE_MAX_NODES, MCP_MAX_EDGES, MCP_MAX_NODES, MCP_NODE_TYPES, MCP_PORTS, McpFlowError,
  buildMcpGraph, buildMcpNode, editableNodeSettings, getMcpNodeMedia, mcpNodeLimit,
  type CreateFlowInput, type McpAssetSource, type McpContextInput, type McpNodeInput, type UpdateFlowInput,
} from './flowSchema';

export { McpFlowError } from './flowSchema';
export interface McpFlowActor { userId: string; supabase: SupabaseClient }
type FlowRecord = Pick<Flow, 'id' | 'user_id' | 'client_id' | 'title' | 'description' | 'flow_data' | 'updated_at' | 'lifecycle_state'>;
const FLOW_FIELDS = 'id,user_id,client_id,title,description,flow_data,updated_at,lifecycle_state';

function flowUrl(flowId: string) {
  const base = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/+$/, '');
  return `${base}/dashboard/canvas-flow/${encodeURIComponent(flowId)}`;
}

function parseInput<T>(schema: { parse: (input: unknown) => T }, input: unknown): T {
  try { return schema.parse(input); }
  catch (error) {
    if (error instanceof McpFlowError) throw error;
    throw new McpFlowError(error instanceof Error ? error.message : 'Invalid tool input.');
  }
}

async function loadOwnedFlow(actor: McpFlowActor, flowId: string): Promise<FlowRecord> {
  const { data, error } = await actor.supabase.from('flows').select(FLOW_FIELDS)
    .eq('id', flowId).eq('user_id', actor.userId).maybeSingle();
  if (error) throw new McpFlowError('Could not read this flow. Please retry.', 503, 'database_unavailable');
  if (!data) throw new McpFlowError('Flow not found in your account.', 404, 'not_found');
  return data as FlowRecord;
}

/** Stored flow JSON is user-writable: never sign a path just because it appears in a flow. */
export function ownedMcpMediaRef(value: unknown, userId: string): string {
  if (typeof value !== 'string' || value.length > 4096) throw new McpFlowError('This asset does not have a supported Glide storage reference.');
  const ref = canonicalizeGcsUrl(value);
  if (!ref.startsWith(`gcs:${userId}/`)) throw new McpFlowError('Only media stored in your Glide account can be used.', 403, 'asset_forbidden');
  const path = ref.slice(4);
  if (path.includes('\\') || /[\x00-\x1f\x7f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new McpFlowError('Invalid media storage reference.');
  }
  return ref;
}

async function previewUrl(ref: string) {
  try { return await getSignedReadUrl(ref.slice(4)); }
  catch { return null; } // The asset remains usable when preview signing is temporarily unavailable.
}

export async function resolveMcpAsset(actor: McpFlowActor, input: { asset_id?: string; source?: McpAssetSource; upload_id?: string }): Promise<{ ref: string; mediaType: 'image' | 'video' }> {
  if ([input.asset_id, input.source, input.upload_id].filter(Boolean).length !== 1) throw new McpFlowError('Provide exactly one of asset_id, source or upload_id.');
  if (input.upload_id) return resolveMcpUpload(actor, input.upload_id);
  if (input.asset_id) {
    const { data, error } = await actor.supabase.from('generations').select('id,media_url,media_type,status')
      .eq('id', input.asset_id).eq('user_id', actor.userId).maybeSingle();
    if (error) throw new McpFlowError('Could not load the source asset.', 503, 'database_unavailable');
    if (!data || data.status !== 'completed' || !['image', 'video'].includes(data.media_type)) throw new McpFlowError('Completed image or video asset not found in your account.', 404, 'not_found');
    return { ref: ownedMcpMediaRef(data.media_url, actor.userId), mediaType: data.media_type };
  }
  const source = input.source!;
  const flow = await loadOwnedFlow(actor, source.flow_id);
  const node = flow.flow_data.nodes.find(candidate => candidate.id === source.node_id);
  const media = node && getMcpNodeMedia(node, source.media_type)[source.index ?? 0];
  if (!media) throw new McpFlowError('Source node has no media at that index.', 404, 'not_found');
  return { ref: ownedMcpMediaRef(media, actor.userId), mediaType: source.media_type };
}

async function resolveNode(actor: McpFlowActor, input: McpNodeInput, previous?: FlowNode): Promise<FlowNode> {
  const node = buildMcpNode(input, previous);
  if (input.asset_id || input.source || input.upload_id) {
    const asset = await resolveMcpAsset(actor, input);
    const expected = input.type === 'videoInputNode' ? 'video' : 'image';
    if (asset.mediaType !== expected) throw new McpFlowError(`This input node requires an ${expected} asset.`);
    node.data[expected === 'video' ? 'videoUrl' : 'imageUrl'] = asset.ref;
  }
  return node;
}

export function stableMcpJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableMcpJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stableMcpJson(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

export function mcpFlowId(userId: string, requestId: string) {
  const hash = createHash('sha256').update(`glide:mcp:flow:${userId}:${requestId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function creationHash(input: unknown) { return createHash('sha256').update(stableMcpJson(input)).digest('hex'); }

async function flowResponse(actor: McpFlowActor, flow: FlowRecord) {
  const nodeLimit = mcpNodeLimit(flow.flow_data.nodes ?? []);
  const nodes = await Promise.all((flow.flow_data.nodes ?? []).slice(0, nodeLimit).map(async node => {
    const media = await Promise.all((['image', 'video'] as const).flatMap(mediaType =>
      getMcpNodeMedia(node, mediaType).slice(0, 4).map(async (value, index) => {
        let ref: string;
        try { ref = ownedMcpMediaRef(value, actor.userId); } catch { return null; }
        return { source: { flow_id: flow.id, node_id: node.id, media_type: mediaType, index }, preview_url: await previewUrl(ref) };
      })));
    return { id: node.id, type: node.type, settings: editableNodeSettings(node), position: node.position,
      status: typeof node.data.status === 'string' ? node.data.status : undefined,
      media: media.filter(Boolean) };
  }));
  return {
    flow_id: flow.id, title: flow.title, description: flow.description, client_id: flow.client_id,
    updated_at: flow.updated_at, url: flowUrl(flow.id), nodes,
    edges: (flow.flow_data.edges ?? []).slice(0, MCP_MAX_EDGES).map(edge => ({ source: edge.source, target: edge.target, source_handle: edge.sourceHandle, target_handle: edge.targetHandle })),
    graph_truncated: flow.flow_data.nodes.length > nodeLimit || flow.flow_data.edges.length > MCP_MAX_EDGES,
  };
}

export async function getMcpContext(actor: McpFlowActor, rawInput: McpContextInput = {}) {
  const input = parseInput(McpContextInputSchema, rawInput);
  const query = input.query?.trim().replace(/[\\%_]/g, '\\$&');
  let clients = actor.supabase.from('clients').select('id,name').order('name').limit(input.limit + 1);
  let flows = actor.supabase.from('flows').select('id,title,client_id,updated_at')
    .eq('user_id', actor.userId).eq('lifecycle_state', 'active').order('updated_at', { ascending: false }).limit(input.limit + 1);
  let assets = actor.supabase.from('generations').select('id,model,prompt,media_type,media_url,width,height,duration_seconds,created_at')
    .eq('user_id', actor.userId).eq('status', 'completed').in('media_type', ['image', 'video'])
    .order('created_at', { ascending: false }).limit(input.limit + 1);
  if (query) { clients = clients.ilike('name', `%${query}%`); flows = flows.ilike('title', `%${query}%`); assets = assets.ilike('prompt', `%${query}%`); }
  const [clientResult, flowResult, assetResult] = await Promise.all([clients, flows, assets]);
  if (clientResult.error || flowResult.error || assetResult.error) throw new McpFlowError('Could not load your Glide context. Please retry.', 503, 'database_unavailable');
  const visibleAssets = await Promise.all((assetResult.data ?? []).slice(0, input.limit).map(async asset => {
    let ref: string;
    try { ref = ownedMcpMediaRef(asset.media_url, actor.userId); } catch { return null; }
    return { asset_id: asset.id, media_type: asset.media_type, model: asset.model, prompt: asset.prompt?.slice(0, 1000),
      width: asset.width, height: asset.height, duration_seconds: asset.duration_seconds, created_at: asset.created_at,
      preview_url: await previewUrl(ref) };
  }));
  return {
    clients: (clientResult.data ?? []).slice(0, input.limit),
    flows: (flowResult.data ?? []).slice(0, input.limit).map(flow => ({ ...flow, flow_id: flow.id, url: flowUrl(flow.id) })),
    assets: visibleAssets.filter(Boolean),
    has_more: { clients: (clientResult.data?.length ?? 0) > input.limit, flows: (flowResult.data?.length ?? 0) > input.limit, assets: (assetResult.data?.length ?? 0) > input.limit },
    node_types: MCP_NODE_TYPES.map(type => ({ type, ...MCP_PORTS[type] })),
    models: Object.values(MODELS).filter(model => model.provider !== 'higgsfield' && ['image', 'video', 'upscale'].includes(model.type)).map(model => ({
      id: model.id, name: model.name, type: model.type, aspect_ratios: model.supportedAspectRatios,
      resolutions: model.supportedResolutions, max_images: model.maxBatchSize, max_reference_images: model.maxReferenceImages ?? 0,
    })),
    run_models: MCP_RUN_MODELS,
    limits: { max_nodes: MCP_MAX_NODES, max_nodes_with_happy_wan_reference: MCP_HAPPY_WAN_REFERENCE_MAX_NODES,
      max_edges: MCP_MAX_EDGES, max_variants_per_run: MCP_RUN_MODELS.max_variants },
    instructions: 'Use run_models for process_image and process_video. The larger models list describes saved canvas nodes only. Use upload_media or request_upload_link for new files, asset_id for completed generations or get_flow for node sources. Creating a flow saves its canvas without running it. For image QA, use review_before_save, inspect_images and record_image_review.',
  };
}

export async function getMcpFlow(actor: McpFlowActor, rawInput: { flow_id: string }) {
  const input = parseInput(GetFlowInputSchema, rawInput);
  return flowResponse(actor, await loadOwnedFlow(actor, input.flow_id));
}

export async function createMcpFlow(actor: McpFlowActor, rawInput: CreateFlowInput) {
  const input = parseInput(CreateFlowInputSchema, rawInput);
  const flowId = mcpFlowId(actor.userId, input.request_id);
  const requestHash = creationHash(input);
  const findExisting = async () => {
    const { data, error } = await actor.supabase.from('flows').select(FLOW_FIELDS)
      .eq('id', flowId).eq('user_id', actor.userId).maybeSingle();
    if (error) throw new McpFlowError('Could not check the previous creation request.', 503, 'database_unavailable');
    if (!data) return null;
    const savedHash = (data.flow_data as FlowData & { _mcp?: { creation_hash?: string } })._mcp?.creation_hash;
    if (savedHash !== requestHash) throw new McpFlowError('This request_id was already used with different input. Use a new UUID for a new flow.', 409, 'idempotency_conflict');
    return data as FlowRecord;
  };
  const existing = await findExisting();
  if (existing) return { ...await flowResponse(actor, existing), replayed: true };
  await validateClient(actor.supabase, input.client_id);
  const nodes = await Promise.all(input.nodes.map(node => resolveNode(actor, node)));
  const graph = buildMcpGraph(nodes, input.edges, new Set(input.nodes.filter(node => !node.position).map(node => node.id)));
  const { data, error } = await actor.supabase.from('flows').insert({
    id: flowId, user_id: actor.userId, client_id: input.client_id, title: input.title,
    description: input.description ?? null, is_template: false, is_shared: false, lifecycle_state: 'active',
    flow_data: { ...graph, _mcp: { creation_hash: requestHash, graph_revision: randomUUID() } },
  }).select(FLOW_FIELDS).single();
  if (error) {
    if (error.code === '23505') {
      const raced = await findExisting();
      if (raced) return { ...await flowResponse(actor, raced), replayed: true };
    }
    throw new McpFlowError('Could not create the flow. Retry using the same request_id.', 503, 'database_unavailable');
  }
  return { ...await flowResponse(actor, data as FlowRecord), replayed: false };
}

function hasActiveJob(node: FlowNode) {
  return ['processing', 'pending', 'queued'].includes(String(node.data.status)) || Boolean(node.data.pendingRequestId)
    || (Array.isArray(node.data.pendingRequests) && node.data.pendingRequests.length > 0);
}

export function assertMcpActiveNodesUnchanged(previous: FlowData, next: FlowData) {
  for (const oldNode of previous.nodes.filter(hasActiveJob)) {
    const nextNode = next.nodes.find(node => node.id === oldNode.id);
    const edgeSignatures = (flow: FlowData) => flow.edges.filter(edge => edge.source === oldNode.id || edge.target === oldNode.id)
      .map(edge => [edge.source, edge.target, edge.sourceHandle, edge.targetHandle].join(':')).sort();
    if (!nextNode || oldNode.type !== nextNode.type || stableMcpJson(oldNode.data) !== stableMcpJson(nextNode.data)
      || stableMcpJson(edgeSignatures(previous)) !== stableMcpJson(edgeSignatures(next))) {
      throw new McpFlowError('Wait for running jobs to finish before editing their nodes or connections.', 409, 'job_in_progress');
    }
  }
}

export async function updateMcpFlow(actor: McpFlowActor, rawInput: UpdateFlowInput) {
  const input = parseInput(UpdateFlowInputSchema, rawInput);
  const flow = await loadOwnedFlow(actor, input.flow_id);
  if (flow.updated_at !== input.expected_updated_at) throw new McpFlowError('This flow changed. Call get_flow and retry with its updated_at.', 409, 'revision_conflict');
  let graph = flow.flow_data;
  if (input.nodes || input.edges) {
    // The connector cannot represent a script with its private take history.
    if (flow.flow_data.nodes.some(node => node.type === 'narrationNode')) {
      throw new McpFlowError('Edit canvases containing Narration nodes in Glide to preserve their recordings.', 409, 'unsupported_graph');
    }
    // A connector graph replacement can't represent private Soul settings or training cards.
    if (flow.flow_data.nodes.some(node => node.type === 'createCharacterNode'
        || node.data.model === 'higgsfield-soul-2' || node.data.model === 'higgsfield-genjutsu')) {
      throw new McpFlowError('Edit canvases containing Higgsfield nodes in Glide to preserve their settings.', 409, 'unsupported_graph');
    }
    const previous = new Map(flow.flow_data.nodes.map(node => [node.id, node]));
    const nodes = input.nodes
      ? await Promise.all(input.nodes.map(node => resolveNode(actor, node, previous.get(node.id))))
      : structuredClone(flow.flow_data.nodes);
    const edges = input.edges ?? flow.flow_data.edges.map(edge => ({ source: edge.source, target: edge.target,
      source_handle: edge.sourceHandle ?? '', target_handle: edge.targetHandle ?? '' }));
    graph = { ...flow.flow_data, ...buildMcpGraph(nodes, edges,
      new Set(input.nodes?.filter(node => !node.position && !previous.has(node.id)).map(node => node.id) ?? [])), viewport: flow.flow_data.viewport };
    // Retain IDs used by pinned prompt references when the connection itself is unchanged.
    const edgeIds = new Set(flow.flow_data.edges.map(edge => edge.id));
    graph.edges = graph.edges.map(edge => {
      const existingId = flow.flow_data.edges.find(old => old.source === edge.source && old.target === edge.target
        && old.sourceHandle === edge.sourceHandle && old.targetHandle === edge.targetHandle)?.id;
      let nextId = existingId ?? edge.id;
      if (!existingId && edgeIds.has(nextId)) nextId = `mcp-edge-${randomUUID()}`;
      edgeIds.add(nextId);
      return { ...edge, id: nextId };
    });
    assertMcpActiveNodesUnchanged(flow.flow_data, graph);
  }
  const updatedAt = new Date(Math.max(Date.now(), Date.parse(flow.updated_at) + 1)).toISOString();
  const previousMcp = (flow.flow_data as FlowData & { _mcp?: Record<string, unknown> })._mcp ?? {};
  const { data, error } = await actor.supabase.from('flows').update({
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    flow_data: { ...graph, _mcp: { ...previousMcp, graph_revision: randomUUID() } }, lifecycle_state: 'active', updated_at: updatedAt,
  }).eq('id', flow.id).eq('user_id', actor.userId).eq('updated_at', input.expected_updated_at).select(FLOW_FIELDS).maybeSingle();
  if (error) throw new McpFlowError('Could not save this flow. Call get_flow before retrying.', 503, 'database_unavailable');
  if (!data) throw new McpFlowError('This flow changed while saving. Call get_flow and retry with its updated_at.', 409, 'revision_conflict');
  return flowResponse(actor, data as FlowRecord);
}
