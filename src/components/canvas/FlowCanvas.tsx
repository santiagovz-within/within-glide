'use client';

import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  BackgroundVariant,
  useReactFlow,
  Panel,
  type Node,
  type Connection,
  type IsValidConnection,
  type Edge,
  type EdgeChange,
  type OnConnectStart,
  type FinalConnectionState,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useFlowStore } from '@/lib/stores/flowStore';
import { characterDraft, characterPhotoSlots, MAX_CHARACTER_PHOTOS } from '@/lib/characterNodes';
import { narrationDraft } from '@/lib/narrationNodes';
import { createCanvasHistory, getCanvasHistoryAction } from '@/lib/canvasHistory';
import { startImageEditRecovery } from '@/lib/imageEditTracker';
import { isImageEditorNode } from '@/lib/imageEdits';
import { useMediaLodStore } from '@/lib/stores/mediaLodStore';
import { useThemeStore } from '@/lib/stores/themeStore';
import { PromptNode } from './nodes/PromptNode';
import { CanvasGenerationPreviewProvider } from './CanvasGenerationPreview';
import { ImageInputNode } from './nodes/ImageInputNode';
import { ImageToPromptNode } from './nodes/ImageToPromptNode';
import { ImageGenNode } from './nodes/ImageGenNode';
import { CreateCharacterNode } from './nodes/CreateCharacterNode';
import { ReferenceVideoNode } from './nodes/ReferenceVideoNode';
import { getReferenceVideoModel } from '@/lib/api/referenceVideo';
import { getReferenceVideoTaggableInputs, REFERENCE_IMAGE_HANDLE, REFERENCE_VIDEO_HANDLE } from './referenceVideoInputs';
import { MusicGenNode } from './nodes/MusicGenNode';
import { NarrationNode } from './nodes/NarrationNode';
import { VideoGenNode } from './nodes/VideoGenNode';
import { UpscaleNode } from './nodes/UpscaleNode';
import { ModifyNode } from './nodes/ModifyNode';
import { SelectNode } from './nodes/SelectNode';
import { OutputNode } from './nodes/OutputNode';
import { GalleryOutputNode } from './nodes/GalleryOutputNode';
import { VideoToGifNode } from './nodes/VideoToGifNode';
import { RemoveBgNode } from './nodes/RemoveBgNode';
import { VideoInputNode } from './nodes/VideoInputNode';
import { MediaInputNode } from './nodes/MediaInputNode';
import { UpscaleMediaNode } from './nodes/UpscaleMediaNode';
import { VideoUpscaleNode } from './nodes/VideoUpscaleNode';
import { GroupNode } from './nodes/GroupNode';
import { CustomEdge } from './edges/CustomEdge';
import { NodeToolbar } from './NodeToolbar';
import { PORT_TYPE_MAP } from './nodes/TypedHandle';
import {
  getActiveMediaSourceHandle,
  getImageOutputIndex,
  getNodeMediaUrls,
  getSourceMediaType,
} from './mediaOutputs';
import type { NodeType, NodeData, ReferenceVideoNodeData, ImageGenNodeData, ImageToPromptNodeData, MediaInputNodeData, PromptNodeData, PromptTag, GenerationPromptSnapshot, VideoGenNodeData } from '@/types';
import { getDefaultImageModel, getDefaultVideoModel, getImageReferenceLimit } from '@/lib/api/models';
import { getVideoGenerationSettings } from '@/lib/videoGenerationSettings';
import { reconcileMediaPromptTags, reconcilePositionalTags, reconcilePromptTags, remapCopiedPromptTags, getVideoFrameTaggableInputs } from '@/lib/promptTags';
import { setPendingFile } from '@/lib/utils/pendingFiles';

const nodeTypes = {
  promptNode: PromptNode,
  imageInputNode: ImageInputNode,
  imageToPromptNode: ImageToPromptNode,
  imageGenNode: ImageGenNode,
  createCharacterNode: CreateCharacterNode,
  videoGenNode: VideoGenNode,
  musicGenNode: MusicGenNode,
  narrationNode: NarrationNode,
  referenceVideoNode: ReferenceVideoNode,
  upscaleNode: UpscaleNode,
  modifyNode: ModifyNode,
  selectNode: SelectNode,
  outputNode: OutputNode,
  galleryOutputNode: GalleryOutputNode,
  videoToGifNode: VideoToGifNode,
  removeBgNode: RemoveBgNode,
  videoInputNode: VideoInputNode,
  mediaInputNode: MediaInputNode,
  upscaleMediaNode: UpscaleMediaNode,
  videoUpscaleNode: VideoUpscaleNode,
  groupNode: GroupNode,
};

const edgeTypes = {
  default: CustomEdge,
};

const DEFAULT_NODE_DATA: Record<NodeType, NodeData> = {
  promptNode:         { prompt: '' },
  imageInputNode:     {},
  imageToPromptNode:  { status: 'idle' },
  createCharacterNode: characterDraft(),
  imageGenNode:       { model: getDefaultImageModel().id, aspectRatio: '1:1', resolution: '1K', numImages: 1, status: 'idle', inputImageUrls: [], imagePortCount: 0 },
  musicGenNode:       { model: 'elevenlabs-music', duration: 30, numSounds: 1, outputFormat: 'mp3_44100_128', status: 'idle' },
  narrationNode:      { status: 'idle' },
  videoGenNode:       { model: getDefaultVideoModel().id, aspectRatio: '16:9', duration: 5, status: 'idle' },
  referenceVideoNode: { model: getDefaultVideoModel().id, aspectRatio: 'adaptive', referenceDuration: 5, videoResolution: '1080p', generateAudio: true, status: 'idle' },
  upscaleNode:        { model: 'seedvr2', scaleFactor: 2, status: 'idle' },
  modifyNode:         { model: 'nano-banana-3', mode: 'mask', aspectRatio: '1:1', resolution: '1K', status: 'idle' },
  selectNode:         {},
  outputNode:         {},
  galleryOutputNode:  {},
  videoToGifNode:     { fps: 12, outputWidth: 480, startTime: 0, duration: 10, ditherLevel: 4 },
  removeBgNode:       { status: 'idle' },
  videoInputNode:     {},
  mediaInputNode:     {},
  upscaleMediaNode:   { model: 'seedvr2', scaleFactor: 2, upscaleFactor: 2, status: 'idle' },
  videoUpscaleNode:   { upscaleFactor: 2, status: 'idle' },
  groupNode:          { label: 'Group', color: 'Blue' },
};

interface ContextMenu { x: number; y: number; canvasX: number; canvasY: number; }
interface ConnectionToastState {
  message: string;
  tone: 'error' | 'success' | 'partial';
}

interface PendingConnection {
  nodeId: string;
  handleId: string | null;
  handleType: string | null;
  selectedNodeIds: string[];
}

// Fields that are derived from edges or represent generation output — must be
// stripped when pasting so a duplicated node starts in a blank state.
const PASTE_CLEAR_FIELDS = new Set([
  'outputImageUrl', 'outputVideoUrl',
  'inputImageUrl',
  'generatedImages', 'generatedAudios',
  'imageEdits',
  'generationSlots',
  'pendingRequests',
  'startFrameUrl', 'endFrameUrl',
  'generatedPrompt',
  'selectedImageUrl',
  'gifUrl',
  'promptConnected', 'promptHistorySource',
]);
// Input nodes own their media directly (user-uploaded) — keep it on paste.
const INPUT_NODE_TYPES = new Set(['imageInputNode', 'videoInputNode', 'mediaInputNode', 'promptNode']);

function pasteCleanData(nodeType: string | undefined, data: NodeData): NodeData {
  if (nodeType === 'createCharacterNode') return characterDraft(data);
  if (nodeType === 'narrationNode') return narrationDraft(data);
  if (nodeType && INPUT_NODE_TYPES.has(nodeType)) return { ...data };
  const d = { ...data } as Record<string, unknown>;
  for (const f of PASTE_CLEAR_FIELDS) delete d[f];
  // Clear video that arrives via connection (not user-uploaded)
  if (nodeType !== 'videoInputNode' && nodeType !== 'mediaInputNode') delete d.videoUrl;
  // Reset array input ports
  if ('inputImageUrls' in d) d.inputImageUrls = [];
  if ('imagePortCount' in d) d.imagePortCount = 0;
  // Prompt text and tags survive paste; connection IDs are remapped once the
  // copied internal and upstream edges have been created.
  // Reset processing status
  if ('status' in d) d.status = 'idle';
  return d as NodeData;
}

function ConnectionToast({ toast }: { toast: ConnectionToastState | null }) {
  if (!toast) return null;
  const background = toast.tone === 'error'
    ? 'var(--color-error)'
    : toast.tone === 'success' ? 'var(--color-success)' : '#b45309';
  return (
    <div
      className="absolute bottom-16 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg text-xs font-medium pointer-events-none"
      style={{ background, color: '#fff', boxShadow: 'var(--shadow-node)' }}
    >
      {toast.message}
    </div>
  );
}

interface FlowCanvasProps {
  isTestUser?: boolean;
  readOnly?: boolean;
  focusNodeId?: string | null;
}

export function FlowCanvas({ isTestUser = false, readOnly = false, focusNodeId = null }: FlowCanvasProps) {
  const { nodes, edges, onNodesChange, onEdgesChange, onConnect, addNode, updateNodeData, setNodes } = useFlowStore();
  const flowId = useFlowStore(state => state.currentFlow?.id);
  useEffect(() => {
    if (flowId && !readOnly) return startImageEditRecovery(flowId);
  }, [flowId, readOnly]);
  const theme = useThemeStore((s) => s.theme);
  const allowedTypes = isTestUser ? (['mediaInputNode', 'videoToGifNode'] as import('@/types').NodeType[]) : undefined;
  const { screenToFlowPosition, fitView, getNodesBounds } = useReactFlow();
  const [contextMenu, setContextMenu]   = useState<ContextMenu | null>(null);
  const [connectionToast, setConnectionToast] = useState<ConnectionToastState | null>(null);
  const [isDragOver, setIsDragOver]     = useState(false);
  const reactFlowWrapper                = useRef<HTMLDivElement>(null);
  const connectionToastTimer            = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardRef                    = useRef<{ nodes: Node<NodeData>[]; edges: Edge[]; incomingEdges: Edge[]; edgeOrder: string[] } | null>(null);
  const [history]                       = useState(() => createCanvasHistory(useFlowStore));
  const nodesRef                        = useRef(nodes);
  const edgesRef                        = useRef(edges);
  const pendingConnectionRef            = useRef<PendingConnection | null>(null);
  const zoomSettleTimer                 = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomInitTimer                   = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cameraGestureActive             = useRef(false);
  const beginCameraMove                 = useMediaLodStore(state => state.beginCameraMove);
  const settleCamera                    = useMediaLodStore(state => state.settleCamera);
  const resetCamera                     = useMediaLodStore(state => state.resetCamera);

  const settleZoom = useCallback((zoom: number) => {
    if (zoomSettleTimer.current) clearTimeout(zoomSettleTimer.current);
    zoomSettleTimer.current = setTimeout(() => settleCamera(zoom), 140);
  }, [settleCamera]);

  const handleMoveStart = useCallback(() => {
    cameraGestureActive.current = true;
    if (zoomSettleTimer.current) clearTimeout(zoomSettleTimer.current);
    beginCameraMove();
  }, [beginCameraMove]);

  const handleMoveEnd = useCallback((zoom: number) => {
    cameraGestureActive.current = false;
    settleZoom(zoom);
  }, [settleZoom]);
  const lastFocusedNodeRef              = useRef<string | null>(null);

  useEffect(() => {
    if (!focusNodeId || lastFocusedNodeRef.current === focusNodeId) return;
    if (!nodes.some((node) => node.id === focusNodeId)) return;
    lastFocusedNodeRef.current = focusNodeId;
    const frame = window.requestAnimationFrame(() => {
      void fitView({
        nodes: [{ id: focusNodeId }],
        padding: 0.8,
        minZoom: 0.75,
        maxZoom: 1.1,
        duration: 500,
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [fitView, focusNodeId, nodes]);

  useEffect(() => {
    if (readOnly || isTestUser) return;
    let frame: number | undefined;
    function addCharacter(event: Event) {
      const targetNodeId = (event as CustomEvent<{ targetNodeId: string }>).detail?.targetNodeId;
      const current = useFlowStore.getState().nodes;
      const target = current.find(node => node.id === targetNodeId && node.type === 'imageGenNode');
      if (!target || target.data.model !== 'higgsfield-soul-2') return;
      // Return to this image node's unfinished draft instead of losing its photo set.
      const draft = current.find(node => node.type === 'createCharacterNode'
        && node.data.targetNodeId === targetNodeId && node.data.status !== 'completed');
      const id = draft?.id ?? 'createCharacterNode-' + crypto.randomUUID();
      const next = current.map(node => node.selected || node.id === id ? { ...node, selected: node.id === id } : node);
      if (!draft) {
        // React Flow resolves group-relative coordinates to absolute bounds.
        const anchor = getNodesBounds([target.parentId ?? target.id]);
        const x = anchor.x + (anchor.width || 400) + 96;
        let y = getNodesBounds([target.id]).y;
        const nearby = current.filter(node => !node.parentId).map(node => getNodesBounds([node.id]))
          .filter(box => box.x < x + 440 && box.x + box.width > x - 40)
          .sort((a, b) => a.y - b.y);
        for (const box of nearby) {
          if (box.y < y + 540 && box.y + box.height > y - 40) y = box.y + box.height + 64;
        }
        next.push({ id, type: 'createCharacterNode', position: { x, y }, selected: true,
          data: { ...characterDraft(), targetNodeId } });
      }
      setNodes(next);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        void fitView({ nodes: [{ id }], padding: 0.4, maxZoom: 1.1, duration: 400 });
      });
    }
    document.addEventListener('node:add-create-character', addCharacter);
    return () => {
      document.removeEventListener('node:add-create-character', addCharacter);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [fitView, getNodesBounds, isTestUser, readOnly, setNodes]);

  const showConnectionToast = useCallback((toast: ConnectionToastState) => {
    if (connectionToastTimer.current) clearTimeout(connectionToastTimer.current);
    setConnectionToast(toast);
    connectionToastTimer.current = setTimeout(() => setConnectionToast(null), 3200);
  }, []);

  useEffect(() => () => {
    if (connectionToastTimer.current) clearTimeout(connectionToastTimer.current);
    if (zoomSettleTimer.current) clearTimeout(zoomSettleTimer.current);
    if (zoomInitTimer.current) clearTimeout(zoomInitTimer.current);
  }, []);

  useLayoutEffect(() => {
    // Prevent the default zoom of 1 from initiating oversized cold-start loads
    // before React Flow completes fitView.
    resetCamera();
  }, [resetCamera]);

  useEffect(() => { nodesRef.current = nodes; }, [nodes]);
  useEffect(() => { edgesRef.current = edges; }, [edges]);
  useEffect(() => history.subscribe(), [history]);

  // Keep tag associations current while retaining missing references for repair.
  useEffect(() => {
    const allNodes = useFlowStore.getState().nodes;
    for (const node of allNodes) {
      if (node.type === 'imageGenNode') {
        const d = node.data as ImageGenNodeData;
        // While a Prompt node feeds this node, the Prompt node owns the text
        // and its positional tags are validated there.
        if (d.promptConnected && !d.promptHistorySource) continue;
        const fixed = reconcilePromptTags(node.id, d.prompt ?? '', d.promptTags ?? [], edges);
        if (fixed) updateNodeData(node.id, { prompt: fixed.prompt, promptTags: fixed.tags });
      } else if (node.type === 'referenceVideoNode') {
        const d = node.data as ReferenceVideoNodeData;
        if (d.promptConnected && !d.promptHistorySource) continue;
        const fixed = reconcileMediaPromptTags(d.prompt ?? '', d.promptTags ?? [],
          getReferenceVideoTaggableInputs(node.id, allNodes, edges));
        if (fixed) updateNodeData(node.id, { prompt: fixed.prompt, promptTags: fixed.tags });
      } else if (node.type === 'videoGenNode') {
        const d = node.data as VideoGenNodeData;
        if (d.promptConnected && !d.promptHistorySource) continue;
        const fixed = reconcileMediaPromptTags(d.prompt ?? '', d.promptTags ?? [], getVideoFrameTaggableInputs(node.id, edges, d));
        if (fixed) updateNodeData(node.id, { prompt: fixed.prompt, promptTags: fixed.tags });
      } else if (node.type === 'promptNode') {
        const d = node.data as PromptNodeData;
        const fixed = reconcilePositionalTags(node.id, d.prompt ?? '', d.promptTags ?? [], allNodes, edges);
        // The Prompt node re-propagates to its targets when its tags change.
        if (fixed) updateNodeData(node.id, { prompt: fixed.prompt, promptTags: fixed.tags });
      }
    }
  }, [edges, updateNodeData]);

  // Listen for node data updates from child components
  useEffect(() => {
    if (readOnly) return;
    function handleNodeUpdate(e: Event) {
      const { nodeId, data } = (e as CustomEvent).detail;
      updateNodeData(nodeId, data);
    }
    document.addEventListener('node:update', handleNodeUpdate);
    return () => document.removeEventListener('node:update', handleNodeUpdate);
  }, [readOnly, updateNodeData]);

  // Live prompt propagation
  useEffect(() => {
    if (readOnly) return;
    function handlePromptPropagate(e: Event) {
      const { sourceNodeId, prompt, promptTags } = (e as CustomEvent).detail as {
        sourceNodeId: string;
        prompt: string;
        promptTags?: PromptTag[];
      };
      const connectedEdges = edges.filter(
        (edge) => edge.source === sourceNodeId && edge.sourceHandle === 'prompt'
      );
      for (const edge of connectedEdges) {
        const target = useFlowStore.getState().nodes.find(node => node.id === edge.target);
        // Remounting an unchanged source must not replace a restored version.
        // Editing the source resumes the live connection.
        if (target?.data.promptHistorySource && JSON.stringify(target.data.promptHistorySource)
          === JSON.stringify({ prompt, promptTags: promptTags ?? [] })) continue;
        updateNodeData(edge.target, { prompt, promptTags: promptTags ?? [], promptHistorySource: undefined });
      }
    }
    document.addEventListener('node:prompt-propagate', handlePromptPropagate);
    return () => document.removeEventListener('node:prompt-propagate', handlePromptPropagate);
  }, [readOnly, edges, updateNodeData]);

  // ── Group selected nodes (Ctrl/Cmd+G) ───────────────────────────────────
  const groupSelectedNodes = useCallback(() => {
    const selectedNodes = nodesRef.current.filter((n) => n.selected && !n.parentId && n.type !== 'groupNode');
    if (selectedNodes.length < 2) return;

    const PADDING = 40;
    const DEFAULT_W = 300;
    const DEFAULT_H = 150;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const node of selectedNodes) {
      const w = (node.measured?.width as number | undefined) ?? DEFAULT_W;
      const h = (node.measured?.height as number | undefined) ?? DEFAULT_H;
      minX = Math.min(minX, node.position.x);
      minY = Math.min(minY, node.position.y);
      maxX = Math.max(maxX, node.position.x + w);
      maxY = Math.max(maxY, node.position.y + h);
    }

    const groupX = minX - PADDING;
    const groupY = minY - PADDING;
    const groupW = maxX - minX + PADDING * 2;
    const groupH = maxY - minY + PADDING * 2;

    const groupId = `groupNode-${Date.now()}`;

    const newGroupNode: Node<NodeData> = {
      id: groupId,
      type: 'groupNode',
      position: { x: groupX, y: groupY },
      style: { width: groupW, height: groupH },
      data: { label: 'Group', color: 'Blue' },
      selected: false,
    };

    const childIds = new Set(selectedNodes.map((n) => n.id));
    const updatedExisting = nodesRef.current.map((node) => {
      if (!childIds.has(node.id)) return node;
      return {
        ...node,
        parentId: groupId,
        position: { x: node.position.x - groupX, y: node.position.y - groupY },
        selected: false,
      };
    });

    // Group node must come first (renders behind children)
    const others   = updatedExisting.filter((n) => !childIds.has(n.id));
    const children = updatedExisting.filter((n) => childIds.has(n.id));
    setNodes([newGroupNode, ...others, ...children]);
  }, [setNodes]);

  // ── Copy / Paste / Delete keyboard shortcuts ─────────────────────────────
  useEffect(() => {
    if (readOnly) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement;
      const inInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
        || target.tagName === 'SELECT' || target.isContentEditable;

      // Read synchronously: rapid shortcuts can run before React's ref effects.
      const live = useFlowStore.getState();
      nodesRef.current = live.nodes;
      edgesRef.current = live.edges;

      if ((e.key === 'Delete' || e.key === 'Backspace') && !inInput) {
        const selectedNodeIds = new Set(nodesRef.current.filter((n) => n.selected).map((n) => n.id));
        const hasSelectedEdges = edgesRef.current.some((e) => e.selected);
        if (selectedNodeIds.size > 0 || hasSelectedEdges) {
          // Snapshot before destructive action so Ctrl+Z can restore it
          history.record();

          // Also remove children of deleted group nodes
          const allToRemove = new Set(selectedNodeIds);
          for (const n of nodesRef.current) {
            if (n.parentId && selectedNodeIds.has(n.parentId)) allToRemove.add(n.id);
          }

          // Compute per-edge downstream state clears for surviving target nodes.
          // We cannot call propagateImageToTarget here (stale closure / nodesRef race),
          // so we compute updates inline from fresh store state and merge into setNodes.
          const freshNodes = useFlowStore.getState().nodes;
          const freshNodeMap = new Map(freshNodes.map((n) => [n.id, n]));
          const edgesToRemove = edgesRef.current.filter(
            (edge) => edge.selected || allToRemove.has(edge.source) || allToRemove.has(edge.target)
          );
          const removedEdgeIds = new Set(edgesToRemove.map((ed) => ed.id));
          const nodeUpdates = new Map<string, Record<string, unknown>>();

          for (const edge of edgesToRemove) {
            if (allToRemove.has(edge.target)) continue; // target being deleted too
            const targetNode = freshNodeMap.get(edge.target);
            const sourceNode = freshNodeMap.get(edge.source);
            if (!targetNode) continue;
            const acc = nodeUpdates.get(edge.target) ?? {};
            const handle = edge.targetHandle ?? '';

            if (getSourceMediaType(sourceNode, edge.sourceHandle) === 'image') {
              const t = targetNode.type ?? '';
              if (t === 'upscaleNode' || t === 'modifyNode' || t === 'removeBgNode' || t === 'imageToPromptNode') {
                nodeUpdates.set(edge.target, { ...acc, inputImageUrl: undefined });
              } else if (t === 'videoGenNode') {
                if (handle === 'start_frame') nodeUpdates.set(edge.target, { ...acc, startFrameUrl: undefined });
                else if (handle === 'end_frame') nodeUpdates.set(edge.target, { ...acc, endFrameUrl: undefined });
              } else if (t === 'imageGenNode') {
                const currentData = targetNode.data as ImageGenNodeData;
                const urls = [...((acc.inputImageUrls as string[] | undefined) ?? currentData.inputImageUrls ?? [])];
                const idx = handle.startsWith('ref_') ? parseInt(handle.split('_')[1]) : 0;
                urls[idx] = '';
                const maxRefs = getImageReferenceLimit(currentData.model);
                const remainingIndexes = edgesRef.current
                  .filter((candidate) =>
                    !removedEdgeIds.has(candidate.id) &&
                    candidate.target === edge.target &&
                    candidate.targetHandle?.startsWith('ref_')
                  )
                  .map((candidate) => Number(candidate.targetHandle?.slice(4)))
                  .filter(Number.isInteger);
                const highestOccupied = remainingIndexes.length > 0 ? Math.max(...remainingIndexes) : -1;
                nodeUpdates.set(edge.target, {
                  ...acc,
                  inputImageUrls: urls,
                  imagePortCount: Math.min(Math.max(highestOccupied + 2, 1), maxRefs),
                });
              }
            }
            if (getSourceMediaType(sourceNode, edge.sourceHandle) === 'video' && (handle === 'video' || handle === 'video_in')) {
              nodeUpdates.set(edge.target, { ...acc, videoUrl: undefined });
            }
            if (edge.sourceHandle === 'prompt') {
              const stillHasPrompt = edgesRef.current.some(
                (e) => !removedEdgeIds.has(e.id) && e.target === edge.target && e.sourceHandle === 'prompt'
              );
              if (!stillHasPrompt) nodeUpdates.set(edge.target, { ...acc, promptConnected: false });
            }
          }

          live.setCanvas(
            freshNodes
              .filter((n) => !allToRemove.has(n.id))
              .map((n) => {
                const upd = nodeUpdates.get(n.id);
                return upd ? { ...n, data: { ...n.data, ...upd } } : n;
              }),
            edgesRef.current.filter(
              (edge) => !edge.selected && !allToRemove.has(edge.source) && !allToRemove.has(edge.target)
            ),
          );
          e.preventDefault();
        }
        return;
      }

      const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
      const ctrlOrCmd = isMac ? e.metaKey : e.ctrlKey;
      if (!ctrlOrCmd) return;
      if (inInput) return;

      // Cmd/Ctrl+Z undoes; Cmd/Ctrl+Shift+Z (or Ctrl+Y on Windows) redoes.
      const historyAction = getCanvasHistoryAction(e, isMac);
      if (historyAction) {
        history[historyAction]();
        e.preventDefault();
        return;
      }

      // Ctrl/Cmd + G → group
      if (e.key === 'g') {
        groupSelectedNodes();
        e.preventDefault();
        return;
      }

      if (e.key === 'c') {
        const selected = nodesRef.current.filter((n) => n.selected);
        if (selected.length === 0) return;
        const selectedIds = new Set(selected.map((n) => n.id));
        // Edges whose both ends are in the selection (copied as-is)
        const copiedEdges = edgesRef.current.filter(
          (edge) => selectedIds.has(edge.source) && selectedIds.has(edge.target)
        );
        // Edges coming INTO selected nodes from non-selected sources — these
        // represent upstream connections that should re-attach on paste.
        const incomingEdges = edgesRef.current.filter(
          (edge) => !selectedIds.has(edge.source) && selectedIds.has(edge.target)
        );
        clipboardRef.current = { nodes: selected, edges: copiedEdges, incomingEdges, edgeOrder: edgesRef.current.map(edge => edge.id) };
        e.preventDefault();
      }

      if (e.key === 'v') {
        const cb = clipboardRef.current;
        if (!cb || cb.nodes.length === 0) return;
        const ts = Date.now();
        const idMap = new Map<string, string>();
        const edgeIdMap = new Map<string, string>();

        const newNodes: Node<NodeData>[] = cb.nodes.map((n, i) => {
          const newId = `${n.type}-${ts}-${i}`;
          idMap.set(n.id, newId);
          return { ...n, id: newId, position: { x: n.position.x + 50, y: n.position.y + 50 }, data: pasteCleanData(n.type, n.data), selected: true } as Node<NodeData>;
        });

        // Preserve the original edge order across internal and upstream edges.
        const copiedEdges = [...cb.edges, ...(cb.incomingEdges ?? [])]
          .sort((a, b) => cb.edgeOrder.indexOf(a.id) - cb.edgeOrder.indexOf(b.id));
        const allPastedEdges = copiedEdges.filter(edge => idMap.has(edge.source) || nodesRef.current.some(node => node.id === edge.source))
          .map((edge, i) => {
            const edgeId = `edge-${ts}-${i}`;
            edgeIdMap.set(edge.id, edgeId);
            return { ...edge, id: edgeId, source: idMap.get(edge.source) ?? edge.source,
              target: idMap.get(edge.target) ?? edge.target, animated: false };
          });
        for (const node of newNodes) {
          if (Array.isArray(node.data.promptTags)) {
            node.data = { ...node.data, promptTags: remapCopiedPromptTags(node.data.promptTags as PromptTag[], idMap, edgeIdMap) };
          }
          if (Array.isArray(node.data.generationPromptHistory)) {
            node.data.generationPromptHistory = (node.data.generationPromptHistory as Array<GenerationPromptSnapshot | null>)
              .map(snapshot => snapshot ? { ...snapshot,
                promptTags: remapCopiedPromptTags(snapshot.promptTags, idMap, edgeIdMap),
              } : null);
          }
        }

        // Reconstruct connection-derived state for pasted nodes.
        // pasteCleanData intentionally clears derived fields (promptConnected,
        // imagePortCount, inputImageUrls…) but leaves the edges intact, so we
        // mirror the same logic as onConnectHandler to restore them before render.
        for (const edge of allPastedEdges) {
          const tgtIdx = newNodes.findIndex((n) => n.id === edge.target);
          if (tgtIdx === -1) continue;
          const sourceNode = newNodes.find((n) => n.id === edge.source)
            ?? nodesRef.current.find((n) => n.id === edge.source);
          if (!sourceNode) continue;

          // ── Prompt connections ──────────────────────────────────────────
          if (edge.targetHandle === 'prompt') {
            let prompt: string | undefined;
            if (sourceNode.type === 'promptNode') {
              prompt = (sourceNode.data as { prompt?: string }).prompt;
            } else if (sourceNode.type === 'imageToPromptNode') {
              prompt = (sourceNode.data as ImageToPromptNodeData).generatedPrompt ?? undefined;
            }
            newNodes[tgtIdx] = {
              ...newNodes[tgtIdx],
              data: {
                ...newNodes[tgtIdx].data,
                promptConnected: true,
                ...(prompt !== undefined ? { prompt } : {}),
                ...(sourceNode.type === 'promptNode' ? { promptTags: (sourceNode.data as PromptNodeData).promptTags ?? [] } : {}),
              } as NodeData,
            };
            continue;
          }

          // ── start_frame / end_frame → videoGenNode ─────────────────────
          if (edge.targetHandle === 'start_frame' || edge.targetHandle === 'end_frame') {
            const imageUrl = getNodeMediaUrls(sourceNode, 'image', edge.sourceHandle)[0];
            if (imageUrl) {
              const field = edge.targetHandle === 'start_frame' ? 'startFrameUrl' : 'endFrameUrl';
              newNodes[tgtIdx] = {
                ...newNodes[tgtIdx],
                data: { ...newNodes[tgtIdx].data, [field]: imageUrl } as NodeData,
              };
            }
            continue;
          }

          // ── video / video_in → videoUrl on target ──────────────────────
          if (edge.targetHandle === 'video' || edge.targetHandle === 'video_in') {
            const videoUrl = getNodeMediaUrls(sourceNode, 'video')[0];
            if (videoUrl) {
              newNodes[tgtIdx] = {
                ...newNodes[tgtIdx],
                data: { ...newNodes[tgtIdx].data, videoUrl } as NodeData,
              };
            }
            continue;
          }

          // ── Multi-image ref_ connections (imageGenNode) ─────────────────
          if (newNodes[tgtIdx].type !== 'imageGenNode' || (!edge.targetHandle?.startsWith('ref_') && edge.targetHandle !== 'reference_image')) continue;

          const imageUrl = getNodeMediaUrls(sourceNode, 'image', edge.sourceHandle)[0];

          const tgtData = newNodes[tgtIdx].data as ImageGenNodeData;
          const urls = [...(tgtData.inputImageUrls ?? [])];
          const refIdx = edge.targetHandle === 'reference_image' ? 0 : Number(edge.targetHandle.slice(4));
          urls[refIdx] = imageUrl ?? '';
          const highestOccupied = Math.max(...allPastedEdges.filter(candidate => candidate.target === edge.target && candidate.targetHandle?.startsWith('ref_')).map(candidate => Number(candidate.targetHandle?.slice(4))), -1);
          const maxRefs = getImageReferenceLimit(tgtData.model);
          newNodes[tgtIdx] = {
            ...newNodes[tgtIdx],
            data: { ...newNodes[tgtIdx].data, inputImageUrls: urls, imagePortCount: Math.min(highestOccupied + 2, maxRefs) } as NodeData,
          };
        }

        useFlowStore.setState({
          nodes: [...nodesRef.current.map((n) => ({ ...n, selected: false })), ...newNodes],
          edges: [...edgesRef.current, ...allPastedEdges], isDirty: true,
        });
        e.preventDefault();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [history, readOnly, groupSelectedNodes]);

  // Connection validation — only allow matching port types
  const isValidConnection = useCallback<IsValidConnection<Edge>>(
    (connectionOrEdge) => {
      const conn = connectionOrEdge as Connection;
      const sourceNode = nodes.find((n) => n.id === conn.source);
      const targetNode = nodes.find((n) => n.id === conn.target);
      if (!sourceNode || !targetNode) return false;

      const srcKey = `${sourceNode.type}:${conn.sourceHandle ?? ''}:source`;
      const tgtKey = `${targetNode.type}:${conn.targetHandle ?? ''}:target`;
      const srcType = getSourceMediaType(sourceNode, conn.sourceHandle) ?? PORT_TYPE_MAP[srcKey];
      const tgtType = PORT_TYPE_MAP[tgtKey];
      const reject = (message: string) => {
        showConnectionToast({ message, tone: 'error' });
        return false;
      };

      if (targetNode.type === 'galleryOutputNode' && conn.targetHandle === 'input') {
        return srcType === 'image' || srcType === 'video' || srcType === 'audio'
          ? true
          : reject('Output Gallery accepts image, video or audio outputs');
      }

      // upscaleMediaNode accepts multiple image or video connections (mode-locked, capped)
      if (targetNode.type === 'upscaleMediaNode' && conn.targetHandle === 'media') {
        if (srcType !== 'image' && srcType !== 'video') {
          return reject('Upscale Media accepts image or video outputs');
        }
        const liveEdges = useFlowStore.getState().edges;
        const liveNodes = useFlowStore.getState().nodes;
        const mediaEdges = liveEdges.filter(
          (e) => e.target === targetNode.id && e.targetHandle === 'media'
        );
        if (mediaEdges.length > 0) {
          // Reject duplicate source
          if (mediaEdges.some((e) => e.source === conn.source && e.sourceHandle === conn.sourceHandle)) {
            return reject('This output is already connected');
          }
          // Mode-lock: all inputs must share the same type
          const firstEdge = mediaEdges[0];
          const lockedSource = liveNodes.find((node) => node.id === firstEdge.source);
          const lockedType = getSourceMediaType(lockedSource, firstEdge.sourceHandle);
          if (lockedType !== srcType) {
            return reject(`Upscale Media is currently locked to ${lockedType ?? 'another media type'} inputs`);
          }
          // Cap: 30 images, 10 videos
          const cap = lockedType === 'video' ? 10 : 30;
          if (mediaEdges.length >= cap) {
            return reject(`Upscale Media has reached its ${cap}-${lockedType} limit`);
          }
        }
        return true;
      }

      if (targetNode.type === 'createCharacterNode') {
        if (conn.targetHandle !== REFERENCE_IMAGE_HANDLE || srcType !== 'image') {
          return reject('Create Character accepts photos only.');
        }
        const references = useFlowStore.getState().edges.filter(edge =>
          edge.target === targetNode.id && edge.targetHandle === REFERENCE_IMAGE_HANDLE);
        if (references.some(edge => edge.source === conn.source && edge.sourceHandle === conn.sourceHandle)) {
          return reject('This photo is already connected.');
        }
        return characterPhotoSlots(targetNode.data, references.length) > 0
          || reject(`Create Character accepts up to ${MAX_CHARACTER_PHOTOS} photos, including uploads.`);
      }

      if (targetNode.type === 'referenceVideoNode' && conn.targetHandle !== 'prompt') {
        const kind = conn.targetHandle === REFERENCE_IMAGE_HANDLE ? 'image'
          : conn.targetHandle === REFERENCE_VIDEO_HANDLE ? 'video' : null;
        if (!kind || srcType !== kind) return reject('Connect the matching image or video output.');
        const config = getReferenceVideoModel(String(targetNode.data.model), targetNode.data.genjutsuMode);
        if (!config) return reject('Select a reference video model first.');
        const references = useFlowStore.getState().edges.filter(e => e.target === targetNode.id
          && (e.targetHandle === REFERENCE_IMAGE_HANDLE || e.targetHandle === REFERENCE_VIDEO_HANDLE));
        const sameKind = references.filter(e => e.targetHandle === conn.targetHandle);
        if (sameKind.some(e => e.source === conn.source && e.sourceHandle === conn.sourceHandle)) {
          return reject('This reference is already connected.');
        }
        const limit = kind === 'image' ? config.maxImages : config.maxVideos;
        if (sameKind.length >= limit || references.length >= config.maxReferences) {
          return reject(`${config.name} accepts up to ${limit} ${kind} references and ${config.maxReferences} total.`);
        }
        return true;
      }

      if (targetNode.type === 'imageGenNode' && conn.targetHandle?.startsWith('ref_')) {
        const referenceIndex = Number(conn.targetHandle.slice(4));
        const limit = getImageReferenceLimit((targetNode.data as ImageGenNodeData).model);
        if (!Number.isInteger(referenceIndex) || referenceIndex >= limit) {
          return reject(`This model accepts up to ${limit} reference images`);
        }
      }

      if (targetNode.type === 'videoGenNode' && conn.targetHandle === 'end_frame'
        && !getVideoGenerationSettings(targetNode.data as VideoGenNodeData).supportsEndFrameOnly) {
        const hasStartFrame = useFlowStore
          .getState()
          .edges.some((e) => e.target === targetNode.id && e.targetHandle === 'start_frame');
        if (!hasStartFrame) {
          return reject('Connect a Start Frame first — End Frame requires a Start Frame');
        }
      }

      // modifyNode's image input accepts image or video (video triggers outpaint mode)
      if (targetNode.type === 'modifyNode' && conn.targetHandle === 'image') {
        if (srcType === 'image' || srcType === 'video') return true;
        return reject('Modify accepts image or video outputs');
      }

      if (!srcType || !tgtType) return true;

      if (srcType !== tgtType) {
        return reject('Incompatible port types — check the connector icons');
      }
      return true;
    },
    [nodes, showConnectionToast]
  );

  const onContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const canvasPos = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      setContextMenu({ x: e.clientX, y: e.clientY, canvasX: canvasPos.x, canvasY: canvasPos.y });
    },
    [screenToFlowPosition]
  );

  function getAutoConnectTargetHandle(sourceHandleId: string | null, targetNodeType: NodeType): string | null {
    if (sourceHandleId === 'audio' && targetNodeType === 'galleryOutputNode') return 'input';
    if (sourceHandleId === 'prompt') {
      if (targetNodeType === 'musicGenNode' || targetNodeType === 'narrationNode' || targetNodeType === 'imageGenNode' || targetNodeType === 'videoGenNode' || targetNodeType === 'referenceVideoNode' || targetNodeType === 'modifyNode') return 'prompt';
    }
    if (sourceHandleId === 'image' || getImageOutputIndex(sourceHandleId) !== null) {
      if (targetNodeType === 'referenceVideoNode' || targetNodeType === 'createCharacterNode') return REFERENCE_IMAGE_HANDLE;
      if (targetNodeType === 'videoGenNode')      return 'start_frame';
      if (targetNodeType === 'imageGenNode')      return 'ref_0';
      if (targetNodeType === 'upscaleNode')       return 'image';
      if (targetNodeType === 'upscaleMediaNode')  return 'media';
      if (targetNodeType === 'modifyNode')        return 'image';
      if (targetNodeType === 'removeBgNode')      return 'image';
      if (targetNodeType === 'outputNode')        return 'image';
      if (targetNodeType === 'imageToPromptNode') return 'image';
      if (targetNodeType === 'selectNode')        return 'input';
    }
    if (sourceHandleId === 'video') {
      if (targetNodeType === 'referenceVideoNode') return REFERENCE_VIDEO_HANDLE;
      if (targetNodeType === 'outputNode')        return 'video';
      if (targetNodeType === 'videoToGifNode')    return 'video';
      if (targetNodeType === 'videoUpscaleNode')  return 'video_in';
      if (targetNodeType === 'upscaleMediaNode')  return 'media';
      if (targetNodeType === 'modifyNode')        return 'image';
    }
    return null;
  }

  function handleAddNode(type: NodeType, position?: { x: number; y: number }) {
    const pos = position ?? (contextMenu ? { x: contextMenu.canvasX, y: contextMenu.canvasY } : { x: 200, y: 200 });
    const nodeId = `${type}-${crypto.randomUUID()}`;
    addNode({
      id: nodeId,
      type,
      position: pos,
      data: { ...DEFAULT_NODE_DATA[type] },
      ...(type === 'groupNode' ? { style: { width: 400, height: 300 } } : {}),
    } as Node<NodeData>);

    // Auto-connect if the menu was opened by dragging from a source handle
    const pending = pendingConnectionRef.current;
    if (pending?.nodeId && pending.handleType === 'source') {
      const targetHandle = getAutoConnectTargetHandle(pending.handleId, type);
      if (targetHandle) {
        const connection: Connection = {
          source:       pending.nodeId,
          sourceHandle: pending.handleId,
          target:       nodeId,
          targetHandle,
        };
        // A new training card can accept the entire selected photo set.
        if (type !== 'createCharacterNode') pendingConnectionRef.current = null;
        onConnectHandler(connection);
      }
    }
    pendingConnectionRef.current = null;
  }

  const propagateImageToTarget = useCallback(
    (sourceNodeId: string, targetEdge: Edge, imageUrl: string | null) => {
      // Always read fresh node data to avoid stale React closure issues
      const freshNodes = useFlowStore.getState().nodes;
      const targetNode = freshNodes.find((n) => n.id === targetEdge.target);
      if (!targetNode) return;
      const handle = targetEdge.targetHandle ?? '';
      const applyUpdates = (updates: Partial<NodeData>) => {
        const current = targetNode.data as Record<string, unknown>;
        const changed = Object.entries(updates).some(([key, value]) => {
          const previous = current[key];
          return Array.isArray(value) && Array.isArray(previous)
            ? value.length !== previous.length || value.some((item, index) => item !== previous[index])
            : value !== previous;
        });
        if (changed) updateNodeData(targetEdge.target, updates);
      };

      if (targetNode.type === 'upscaleNode' || targetNode.type === 'modifyNode' || targetNode.type === 'removeBgNode') {
        applyUpdates({ inputImageUrl: imageUrl ?? undefined });
      } else if (targetNode.type === 'imageToPromptNode') {
        applyUpdates({ inputImageUrl: imageUrl ?? undefined });
      } else if (targetNode.type === 'videoGenNode') {
        if (handle === 'start_frame') applyUpdates({ startFrameUrl: imageUrl ?? undefined });
        else if (handle === 'end_frame') applyUpdates({ endFrameUrl: imageUrl ?? undefined });
      } else if (targetNode.type === 'imageGenNode') {
        const currentData = targetNode.data as ImageGenNodeData;
        const urls = [...(currentData.inputImageUrls ?? [])];
        if (handle.startsWith('ref_')) {
          const idx = parseInt(handle.split('_')[1]);
          urls[idx] = imageUrl ?? '';
        } else {
          urls[0] = imageUrl ?? '';
        }
        const maxRefs = getImageReferenceLimit(currentData.model);
        const referenceIndexes = useFlowStore.getState().edges
          .filter((edge) =>
            edge.target === targetEdge.target &&
            edge.targetHandle?.startsWith('ref_')
          )
          .map((edge) => Number(edge.targetHandle?.slice(4)))
          .filter(Number.isInteger);
        const highestOccupied = referenceIndexes.length > 0 ? Math.max(...referenceIndexes) : -1;
        applyUpdates({
          inputImageUrls: urls,
          imagePortCount: Math.min(Math.max(highestOccupied + 2, 1), maxRefs),
        });
      }
    },
    [updateNodeData]
  );

  // Resolve outputs on load, completion, generation history and image-edit
  // favorites, including clearing a target when its chosen slot is unavailable.
  useEffect(() => {
    for (const edge of edges) {
      if (getImageOutputIndex(edge.sourceHandle) === null && edge.sourceHandle !== 'image') continue;
      const source = nodes.find((node) => node.id === edge.source);
      if (!source || !isImageEditorNode(source)) continue;
      propagateImageToTarget(source.id, edge, getNodeMediaUrls(source, 'image', edge.sourceHandle)[0] ?? null);
    }
  }, [nodes, edges, propagateImageToTarget]);

  useEffect(() => {
    if (readOnly) return;
    function handleImagePropagate(e: Event) {
      const { sourceNodeId, imageUrl } = (e as CustomEvent).detail as { sourceNodeId: string; imageUrl: string | null };
      const { nodes: freshNodes, edges: freshEdges } = useFlowStore.getState();
      const sourceNode = freshNodes.find((node) => node.id === sourceNodeId);
      const connectedEdges = freshEdges.filter(
        (edge) => edge.source === sourceNodeId && getSourceMediaType(sourceNode, edge.sourceHandle) === 'image'
      );
      for (const edge of connectedEdges) {
        propagateImageToTarget(sourceNodeId, edge, sourceNode && isImageEditorNode(sourceNode)
          ? getNodeMediaUrls(sourceNode, 'image', edge.sourceHandle)[0] ?? null
          : imageUrl);
      }
    }
    document.addEventListener('node:image-propagate', handleImagePropagate);
    return () => document.removeEventListener('node:image-propagate', handleImagePropagate);
  }, [readOnly, edges, nodes, propagateImageToTarget]);

  useEffect(() => {
    if (readOnly) return;
    function handleVideoPropagate(e: Event) {
      const { sourceNodeId, videoUrl } = (e as CustomEvent).detail as { sourceNodeId: string; videoUrl: string };
      const connectedEdges = edges.filter((edge) => edge.source === sourceNodeId && edge.sourceHandle === 'video');
      for (const edge of connectedEdges) {
        if (edge.targetHandle === 'video' || edge.targetHandle === 'video_in') {
          updateNodeData(edge.target, { videoUrl });
        }
      }
    }
    document.addEventListener('node:video-propagate', handleVideoPropagate);
    return () => document.removeEventListener('node:video-propagate', handleVideoPropagate);
  }, [readOnly, edges, updateNodeData]);

  // Remove edges from a specific source handle (fired by MediaInputNode when switching media type).
  useEffect(() => {
    if (readOnly) return;
    function handleRemoveSourceEdges(e: Event) {
      const { nodeId, handleId } = (e as CustomEvent).detail as { nodeId: string; handleId: string };
      const freshEdges = useFlowStore.getState().edges;
      const toRemove = freshEdges.filter((edge) => edge.source === nodeId && edge.sourceHandle === handleId);
      if (toRemove.length === 0) return;
      for (const edge of toRemove) {
        if (handleId === 'image') propagateImageToTarget(nodeId, edge, null);
        if (handleId === 'video' && (edge.targetHandle === 'video' || edge.targetHandle === 'video_in')) {
          updateNodeData(edge.target, { videoUrl: undefined });
        }
      }
      const removeIds = new Set(toRemove.map((edge) => edge.id));
      useFlowStore.getState().setEdges(freshEdges.filter((e) => !removeIds.has(e.id)));
    }
    document.addEventListener('node:remove-source-edges', handleRemoveSourceEdges);
    return () => document.removeEventListener('node:remove-source-edges', handleRemoveSourceEdges);
  }, [readOnly, propagateImageToTarget, updateNodeData]);

  const connectSingle = useCallback(
    (connection: Connection) => {
      // ── Single-connection enforcement ────────────────────────────────
      const freshNodes = useFlowStore.getState().nodes;
      const freshEdges = useFlowStore.getState().edges;
      const targetNode = freshNodes.find((n) => n.id === connection.target);

      const isReferenceInput = (targetNode?.type === 'referenceVideoNode'
        && (connection.targetHandle === REFERENCE_IMAGE_HANDLE || connection.targetHandle === REFERENCE_VIDEO_HANDLE))
        || (targetNode?.type === 'createCharacterNode' && connection.targetHandle === REFERENCE_IMAGE_HANDLE);
      if (targetNode?.type !== 'galleryOutputNode' && targetNode?.type !== 'upscaleMediaNode' && !isReferenceInput) {
        const existing = freshEdges.filter(
          (e) => e.target === connection.target && e.targetHandle === connection.targetHandle
        );
        if (existing.length > 0) {
          for (const edge of existing) {
            const edgeSource = freshNodes.find((node) => node.id === edge.source);
            if (getSourceMediaType(edgeSource, edge.sourceHandle) === 'image') {
              propagateImageToTarget(edge.source, edge, null);
            }
            if (edge.sourceHandle === 'prompt') updateNodeData(edge.target, { promptConnected: false });
          }
          const removedIds = new Set(existing.map((e) => e.id));
          useFlowStore.getState().setEdges(freshEdges.filter((e) => !removedIds.has(e.id)));
        }
      }

      // Add the new edge (reads fresh edges from store after the setEdges above)
      onConnect(connection);

      // ── Post-connect propagation ─────────────────────────────────────
      if (connection.sourceHandle === 'prompt') {
        const sourceNode = useFlowStore.getState().nodes.find((n) => n.id === connection.source);
        if (sourceNode?.type === 'promptNode') {
          const { prompt, promptTags } = sourceNode.data as PromptNodeData;
          updateNodeData(connection.target, { prompt: prompt ?? '', promptTags: promptTags ?? [], promptHistorySource: undefined, promptConnected: true });
        } else if (sourceNode?.type === 'imageToPromptNode') {
          const { generatedPrompt } = sourceNode.data as ImageToPromptNodeData;
          updateNodeData(connection.target, { prompt: generatedPrompt ?? '', promptHistorySource: undefined, promptConnected: true });
        }
      }

      const latestNodes = useFlowStore.getState().nodes;
      const sourceNode = latestNodes.find((n) => n.id === connection.source);
      const sourceMediaType = getSourceMediaType(sourceNode, connection.sourceHandle);

      if (sourceNode && sourceMediaType === 'image') {
        const imageUrl = getNodeMediaUrls(sourceNode, 'image', connection.sourceHandle)[0];
        propagateImageToTarget(connection.source, {
          id: '', source: connection.source, target: connection.target,
          sourceHandle: connection.sourceHandle, targetHandle: connection.targetHandle,
        }, imageUrl ?? null);
      }

      if (sourceNode && sourceMediaType === 'video' && (connection.targetHandle === 'video' || connection.targetHandle === 'video_in')) {
        const videoUrl = getNodeMediaUrls(sourceNode, 'video')[0];
        if (videoUrl) updateNodeData(connection.target, { videoUrl });
      }
    },
    [onConnect, updateNodeData, propagateImageToTarget]
  );

  const onConnectHandler = useCallback(
    (connection: Connection) => {
      const pending = pendingConnectionRef.current;
      const selectedNodeIds = pending?.nodeId === connection.source
        ? pending.selectedNodeIds
        : [];
      if (selectedNodeIds.length <= 1) {
        connectSingle(connection);
        return;
      }

      const freshNodes = useFlowStore.getState().nodes;
      const freshEdges = useFlowStore.getState().edges;
      const sourceNode = freshNodes.find((node) => node.id === connection.source);
      const targetNode = freshNodes.find((node) => node.id === connection.target);
      const draggedMediaType = getSourceMediaType(sourceNode, connection.sourceHandle);
      const isGallery = targetNode?.type === 'galleryOutputNode' && connection.targetHandle === 'input';
      const isUpscaleMedia = targetNode?.type === 'upscaleMediaNode' && connection.targetHandle === 'media';
      const isReferenceVideo = targetNode?.type === 'referenceVideoNode'
        && (connection.targetHandle === REFERENCE_IMAGE_HANDLE || connection.targetHandle === REFERENCE_VIDEO_HANDLE);
      const isCharacter = targetNode?.type === 'createCharacterNode' && connection.targetHandle === REFERENCE_IMAGE_HANDLE;
      const isImageGeneration = targetNode?.type === 'imageGenNode' && connection.targetHandle?.startsWith('ref_');

      if (!sourceNode || !targetNode || !draggedMediaType || (!isGallery && !isUpscaleMedia && !isImageGeneration && !isReferenceVideo && !isCharacter)) {
        connectSingle(connection);
        return;
      }

      const orderedNodes = [
        sourceNode,
        ...selectedNodeIds
          .filter((nodeId) => nodeId !== sourceNode.id)
          .map((nodeId) => freshNodes.find((node) => node.id === nodeId))
          .filter((node): node is Node<NodeData> => !!node),
      ];
      const skipped = { incompatible: 0, duplicate: 0, limit: 0 };
      const sources: Array<{ node: Node<NodeData>; handle: string }> = [];

      for (const node of orderedNodes) {
        if (node.id === targetNode.id && node.id !== sourceNode.id) {
          skipped.incompatible += 1;
          continue;
        }
        const handle = node.id === sourceNode.id
          ? connection.sourceHandle
          : getActiveMediaSourceHandle(node, draggedMediaType, freshNodes, freshEdges);
        if (!handle || getSourceMediaType(node, handle) !== draggedMediaType) {
          skipped.incompatible += 1;
          continue;
        }
        sources.push({ node, handle });
      }

      const plannedConnections: Connection[] = [];

      if (isGallery || isUpscaleMedia || isReferenceVideo || isCharacter) {
        const targetHandle = connection.targetHandle;
        const existingTargetEdges = freshEdges.filter(
          (edge) => edge.target === targetNode.id && edge.targetHandle === targetHandle
        );
        const existingSourceKeys = new Set(
          existingTargetEdges.map((edge) => `${edge.source}:${edge.sourceHandle ?? ''}`)
        );
        const plannedSourceKeys = new Set<string>();
        const referenceConfig = isReferenceVideo ? getReferenceVideoModel(String(targetNode.data.model), targetNode.data.genjutsuMode) : undefined;
        const referenceCount = freshEdges.filter(edge => edge.target === targetNode.id
          && (edge.targetHandle === REFERENCE_IMAGE_HANDLE || edge.targetHandle === REFERENCE_VIDEO_HANDLE)).length;
        let capacity = Number.POSITIVE_INFINITY;
        if (isCharacter) capacity = characterPhotoSlots(targetNode.data, existingTargetEdges.length);
        else if (referenceConfig) {
          const kindLimit = draggedMediaType === 'video' ? referenceConfig.maxVideos : referenceConfig.maxImages;
          capacity = Math.min(kindLimit - existingTargetEdges.length, referenceConfig.maxReferences - referenceCount);
        } else if (isUpscaleMedia) {
          capacity = (draggedMediaType === 'video' ? 10 : 30) - existingTargetEdges.length;
        }

        for (const source of sources) {
          const key = `${source.node.id}:${source.handle}`;
          if (existingSourceKeys.has(key) || plannedSourceKeys.has(key)) {
            skipped.duplicate += 1;
            continue;
          }
          if (plannedConnections.length >= capacity) {
            skipped.limit += 1;
            continue;
          }
          plannedSourceKeys.add(key);
          plannedConnections.push({
            source: source.node.id,
            sourceHandle: source.handle,
            target: targetNode.id,
            targetHandle,
          });
        }
      } else {
        const targetData = targetNode.data as ImageGenNodeData;
        const limit = getImageReferenceLimit(targetData.model);
        const primaryHandle = connection.targetHandle as string;
        const existingRefEdges = freshEdges.filter(
          (edge) => edge.target === targetNode.id && edge.targetHandle?.startsWith('ref_')
        );
        const occupiedHandles = new Set(
          existingRefEdges
            .map((edge) => edge.targetHandle as string)
            .filter((handle) => handle !== primaryHandle)
        );
        const existingSources = new Set(
          existingRefEdges
            .filter((edge) => edge.targetHandle !== primaryHandle)
            .map((edge) => `${edge.source}:${edge.sourceHandle ?? ''}`)
        );
        const freeHandles = Array.from({ length: limit }, (_, index) => `ref_${index}`)
          .filter((handle) => handle !== primaryHandle && !occupiedHandles.has(handle));

        sources.forEach((source, index) => {
          const sourceKey = `${source.node.id}:${source.handle}`;
          if (index > 0 && existingSources.has(sourceKey)) {
            skipped.duplicate += 1;
            return;
          }
          const targetHandle = index === 0 ? primaryHandle : freeHandles.shift();
          if (!targetHandle) {
            skipped.limit += 1;
            return;
          }
          existingSources.add(sourceKey);
          plannedConnections.push({
            source: source.node.id,
            sourceHandle: source.handle,
            target: targetNode.id,
            targetHandle,
          });
        });
      }

      for (const plannedConnection of plannedConnections) {
        connectSingle(plannedConnection);
      }

      if (isImageGeneration) {
        const finalRefIndexes = useFlowStore.getState().edges
          .filter((edge) => edge.target === targetNode.id && edge.targetHandle?.startsWith('ref_'))
          .map((edge) => Number(edge.targetHandle?.slice(4)))
          .filter(Number.isInteger);
        const limit = getImageReferenceLimit((targetNode.data as ImageGenNodeData).model);
        const highestOccupied = finalRefIndexes.length > 0 ? Math.max(...finalRefIndexes) : -1;
        updateNodeData(targetNode.id, {
          imagePortCount: Math.min(Math.max(highestOccupied + 2, 1), limit),
        });
      }

      const skippedTotal = skipped.incompatible + skipped.duplicate + skipped.limit;
      const reasons = [
        skipped.incompatible > 0 ? `${skipped.incompatible} incompatible` : null,
        skipped.duplicate > 0 ? `${skipped.duplicate} already connected` : null,
        skipped.limit > 0 ? `${skipped.limit} over limit` : null,
      ].filter(Boolean).join(', ');
      showConnectionToast({
        message: skippedTotal > 0
          ? `Connected ${plannedConnections.length} node${plannedConnections.length === 1 ? '' : 's'} · Skipped ${skippedTotal} (${reasons})`
          : `Connected ${plannedConnections.length} nodes`,
        tone: skippedTotal > 0 ? 'partial' : 'success',
      });
    },
    [connectSingle, showConnectionToast, updateNodeData]
  );

  const onEdgesChangeHandler = useCallback(
    (changes: EdgeChange[]) => {
      for (const change of changes) {
        if (change.type !== 'remove') continue;
        const edge = edges.find((e) => e.id === change.id);
        if (!edge) continue;
        const sourceNode = nodes.find((node) => node.id === edge.source);
        const sourceMediaType = getSourceMediaType(sourceNode, edge.sourceHandle);
        if (sourceMediaType === 'image') {
          propagateImageToTarget(edge.source, edge, null);
        }
        if (sourceMediaType === 'video' && (edge.targetHandle === 'video' || edge.targetHandle === 'video_in')) {
          updateNodeData(edge.target, { videoUrl: undefined });
        }
        if (edge.sourceHandle === 'prompt') {
          // Check if the target still has another prompt edge after this removal
          const remaining = edges.filter((e) => e.id !== edge.id && e.target === edge.target && e.sourceHandle === 'prompt');
          if (remaining.length === 0) {
            updateNodeData(edge.target, { promptConnected: false });
          }
        }
      }
      onEdgesChange(changes);
    },
    [edges, nodes, onEdgesChange, propagateImageToTarget, updateNodeData]
  );

  const onConnectStart: OnConnectStart = useCallback((_, params) => {
    const nodeId = params.nodeId ?? '';
    const selectedNodes = nodesRef.current.filter(
      (node) => node.selected && node.type !== 'groupNode'
    );
    const selectedNodeIds = selectedNodes.some((node) => node.id === nodeId)
      ? selectedNodes.map((node) => node.id)
      : [nodeId];
    pendingConnectionRef.current = {
      nodeId,
      handleId:   params.handleId   ?? null,
      handleType: params.handleType ?? null,
      selectedNodeIds,
    };
  }, []);

  const onConnectEnd = useCallback((event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => {
    // Only open menu when the drag ends without connecting to a valid target
    if (connectionState.isValid === true) {
      pendingConnectionRef.current = null;
      return;
    }
    if (connectionState.toHandle) {
      pendingConnectionRef.current = null;
      return;
    }
    const pending = pendingConnectionRef.current;
    if (!pending?.nodeId) return;

    const e = event as MouseEvent;
    const canvasPos = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    setContextMenu({ x: e.clientX, y: e.clientY, canvasX: canvasPos.x, canvasY: canvasPos.y });
  }, [screenToFlowPosition]);

  function overCharacterNode(e: React.DragEvent) {
    return (e.target as Element).closest('.react-flow__node-createCharacterNode') !== null;
  }

  function onDragOver(e: React.DragEvent) {
    const hasMediaFile = Array.from(e.dataTransfer.items).some(
      (item) => item.kind === 'file' && (item.type.startsWith('image/') || item.type.startsWith('video/'))
    );
    if (!hasMediaFile) return;
    e.preventDefault();
    // The nested photo dropzone sets its own copy cursor when it can accept files.
    const onCharacter = overCharacterNode(e);
    e.dataTransfer.dropEffect = onCharacter ? 'none' : 'copy';
    setIsDragOver(!onCharacter);
  }

  function onDragLeave(e: React.DragEvent) {
    if (!reactFlowWrapper.current?.contains(e.relatedTarget as globalThis.Node | null)) {
      setIsDragOver(false);
    }
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    // A disabled or full training card has no dropzone to stop bubbling.
    if (overCharacterNode(e)) return;

    const files = Array.from(e.dataTransfer.files).filter(
      (f) => f.type.startsWith('image/') || f.type.startsWith('video/')
    );
    if (files.length === 0) return;

    const canvasPos = screenToFlowPosition({ x: e.clientX, y: e.clientY });

    files.forEach((file, i) => {
      const position = { x: canvasPos.x + i * 280, y: canvasPos.y };
      const nodeId = `mediaInputNode-${Date.now()}-${i}`;
      const isImage = file.type.startsWith('image/');

      // Seed the complete uploading state before adding the node. The node then
      // consumes the file after it mounts, so every dropped file follows one
      // rendering and upload path instead of briefly mounting as an empty card.
      addNode({
        id: nodeId,
        type: 'mediaInputNode',
        position,
        data: {
          uploadStatus: 'uploading',
          mediaType: isImage ? 'image' : 'video',
          // This browser-local URL lets the blurred preview render in the very
          // first node frame, before the upload pipeline starts.
          uploadPreviewUrl: isImage ? URL.createObjectURL(file) : undefined,
        } as MediaInputNodeData,
      } as Node<NodeData>);

      // Store the file until MediaInputNode mounts. Dispatching the file to an
      // unmounted node races its event listeners, while this lets the uploading
      // shell and the pipeline begin as a single visual state.
      setPendingFile(nodeId, file);
    });
  }

  const selectedCount = nodes.filter((n) => n.selected && n.type !== 'groupNode').length;

  return (
    <CanvasGenerationPreviewProvider readOnly={readOnly}>
    <div
      ref={reactFlowWrapper}
      className="w-full h-full relative"
      onContextMenu={readOnly ? undefined : onContextMenu}
      onDragOverCapture={readOnly ? undefined : onDragOver}
      onDropCapture={readOnly ? undefined : () => setIsDragOver(false)}
      onDragLeave={readOnly ? undefined : onDragLeave}
      onDrop={readOnly ? undefined : onDrop}
    >
      {isDragOver && (
        <div
          className="absolute inset-0 z-30 flex items-center justify-center pointer-events-none"
          style={{ background: 'rgba(59,158,255,0.08)', border: '2px dashed var(--color-accent)' }}
        >
          <p className="text-sm font-medium" style={{ color: 'var(--color-accent)' }}>
            Drop image to create an Image Input node
          </p>
        </div>
      )}

      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={readOnly ? undefined : onNodesChange}
        onEdgesChange={readOnly ? undefined : onEdgesChangeHandler}
        onConnect={readOnly ? undefined : onConnectHandler}
        onConnectStart={readOnly ? undefined : onConnectStart}
        onConnectEnd={readOnly ? undefined : onConnectEnd}
        isValidConnection={isValidConnection}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        proOptions={{ hideAttribution: true }}
        defaultEdgeOptions={{ animated: false, type: 'default' }}
        fitView
        fitViewOptions={{ padding: 0.2 }}
        onInit={(instance) => {
          // fitView is applied during initialization; this fallback also
          // covers canvases where no camera gesture emits onMoveEnd.
          zoomInitTimer.current = setTimeout(() => {
            if (
              !cameraGestureActive.current
              && useMediaLodStore.getState().settledZoom === null
            ) {
              settleZoom(instance.getViewport().zoom);
            }
          }, 200);
        }}
        onMoveStart={handleMoveStart}
        onMoveEnd={(_, viewport) => handleMoveEnd(viewport.zoom)}
        minZoom={0.1}
        maxZoom={2}
        nodesDraggable={!readOnly}
        nodesConnectable={!readOnly}
        elementsSelectable={!readOnly}
        // The keyboard handler owns deletion and its history snapshot.
        deleteKeyCode={null}
        multiSelectionKeyCode="Shift"
        selectionKeyCode="Shift"
        style={{ background: 'var(--color-bg-darkest)' }}
      >
        <Background variant={BackgroundVariant.Dots} gap={28} size={1.5} color={theme === 'light' ? '#29292A' : 'rgba(255,255,255,0.32)'} />
        <Controls showInteractive={false} />
        <MiniMap
          nodeColor="var(--color-bg-surface)"
          maskColor="rgba(0,0,0,0.4)"
          style={{ background: 'var(--color-bg-elevated)', border: 'var(--border-default)' }}
        />
        {!readOnly && <Panel position="bottom-center">
          <p className="text-xs" style={{ color: 'var(--color-white-muted)' }}>
            Right-click to add nodes · Shift+click or drag to multi-select · Ctrl+G to group · Delete removes selected · Cmd/Ctrl+Z undo · Cmd/Ctrl+Shift+Z redo
          </p>
        </Panel>}
      </ReactFlow>

      <ConnectionToast toast={connectionToast} />

      {!readOnly && contextMenu && (
        <NodeToolbar
          x={contextMenu.x}
          y={contextMenu.y}
          onAdd={(type) => handleAddNode(type)}
          onClose={() => { pendingConnectionRef.current = null; setContextMenu(null); }}
          selectedCount={selectedCount}
          onGroup={groupSelectedNodes}
          allowedTypes={allowedTypes}
        />
      )}
    </div>
    </CanvasGenerationPreviewProvider>
  );
}
