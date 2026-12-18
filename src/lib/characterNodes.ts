import type { CreateCharacterNodeData, FlowData, NodeData } from '@/types';

export const MAX_CHARACTER_PHOTOS = 20;

// A local duplicate can reuse uploaded photos. A copied training job must
// never resume polling or change the character selected on its original node.
export function characterDraft(source?: NodeData): CreateCharacterNodeData {
  return {
    name: typeof source?.name === 'string' ? source.name : '',
    photoUrls: Array.isArray(source?.photoUrls) ? [...source.photoUrls] : [],
    status: 'idle',
    ...(typeof source?.label === 'string' ? { label: source.label } : {}),
  };
}

export function characterPhotoSlots(data: NodeData, connections: number): number {
  const uploads = Array.isArray(data.photoUrls) ? data.photoUrls.length : 0;
  return Math.max(0, MAX_CHARACTER_PHOTOS - uploads - connections);
}

// Sanitize before signing media for a viewer or copying another user's flow.
// Standalone media nodes remain part of the shared canvas, but a new owner's
// training set must be assembled explicitly in their own account.
export function withoutPrivateCharacters(flow: FlowData): FlowData {
  if (!Array.isArray(flow?.nodes)) return flow;
  const characters = new Set<string>();
  const nodes = flow.nodes.map(node => {
    if (node.type === 'createCharacterNode') {
      characters.add(node.id);
      return { ...node, data: characterDraft() };
    }
    if (node.type === 'imageGenNode' && node.data?.higgsfieldSoulId !== undefined) {
      const data = { ...node.data };
      delete data.higgsfieldSoulId;
      return { ...node, data };
    }
    return node;
  });
  const edges = characters.size && Array.isArray(flow.edges)
    ? flow.edges.filter(edge => !characters.has(edge.target) && !characters.has(edge.source))
    : flow.edges;
  return { ...flow, nodes, edges };
}
