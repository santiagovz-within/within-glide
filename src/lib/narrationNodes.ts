import type { FlowData, NarrationNodeData, NodeData } from '@/types';

/** A take belongs to the particular canvas, node and paragraph that generated it. */
export function narrationDraft(source: NodeData): NarrationNodeData {
  const { narration, label } = source as NarrationNodeData;
  return {
    status: 'idle',
    ...(typeof label === 'string' ? { label } : {}),
    ...(Array.isArray(narration?.paragraphs) ? {
      narration: {
        defaults: { ...narration.defaults },
        paragraphs: narration.paragraphs.map(({ text, settings }) => ({
          id: crypto.randomUUID(), text, settings: { ...settings }, locked: false, takes: [],
        })),
      },
    } : {}),
  };
}

/** Shared previews can play the final track. Copies start with an editable,
 * ungenerated script, even when the template owner creates their own copy. */
export function resetNarrations(flow: FlowData, preview = false): FlowData {
  if (!Array.isArray(flow?.nodes)) return flow;
  const nodes = flow.nodes.map(node => {
    if (node.type !== 'narrationNode') return node;
    const data = narrationDraft(node.data);
    const original = node.data as NarrationNodeData;
    // Disconnecting a prompt retains its cached text. Share only a live source
    // or the currently edited script, never an abandoned input.
    if (flow.edges?.some(edge => edge.target === node.id && edge.targetHandle === 'prompt')) {
      data.prompt = original.prompt ?? '';
      data.promptConnected = true;
    }
    const [output] = original.generatedAudios ?? [];
    if (preview && output) {
      data.generatedAudios = [output];
      data.status = 'completed';
    }
    return { ...node, data };
  });
  return { ...flow, nodes };
}
