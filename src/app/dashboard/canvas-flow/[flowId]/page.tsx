'use client';

import { useEffect, useCallback, useMemo, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ReactFlowProvider } from '@xyflow/react';
import { CanvasSaveContext, waitForCanvasSave } from '@/components/canvas/canvasSave';
import { FlowCanvas } from '@/components/canvas/FlowCanvas';
import { ClientPickerDialog } from '@/components/clients/ClientPickerDialog';
import { FlowClientGate } from '@/components/clients/FlowClientGate';
import { TopBar } from '@/components/layout/TopBar';
import { useFlowStore } from '@/lib/stores/flowStore';
import { createClient } from '@/lib/supabase/client';
import { AUTOSAVE_DEBOUNCE_MS } from '@/lib/utils/constants';
import { createFlowThumbnail, extractFlowThumbnailSource } from '@/lib/utils/flowThumbnail';
import { mergeGenerationNodes, mcpGraphRevision } from '@/lib/generationReconciliation';
import type { FlowData } from '@/types';
import { canonicalizeGcsValue } from '@/lib/utils/mediaUtils';
import {
  shouldActivateFlow,
  shouldDiscardAbandonedFlow,
} from '@/lib/utils/flowPersistence';

export default function FlowEditorPage() {
  const params = useParams<{ flowId: string }>();
  const { flowId } = params;
  const router = useRouter();
  const searchParams = useSearchParams();
  const focusNodeId = searchParams.get('focusNode');
  const {
    setCurrentFlow, nodes, edges,
    isDirty, isSaving, setDirty, setSaving, setLastSaved, currentFlow,
  } = useFlowStore();
  const supabase = useMemo(() => createClient(), []);
  const thumbnailAttempts = useRef({ sourceUrl: null as string | null, failures: 0 });
  const previousThumbnailSource = useRef<string | null | undefined>(undefined);
  const isDraftFlow = useRef(false);
  const hasLoadedFlow = useRef(false);
  const discardRequested = useRef(false);
  const latestNodes = useRef(nodes);
  const [isTestUser, setIsTestUser] = useState(false);
  const [isOwner, setIsOwner] = useState(true);
  const [isShared, setIsShared] = useState(false);
  const [choosingForkClient, setChoosingForkClient] = useState(false);
  const [isForking, setIsForking] = useState(false);
  const [connectorConflict, setConnectorConflict] = useState(false);

  const loadFlow = useCallback(async () => {
    const res = await fetch(`/api/flows/${flowId}`);
    if (!res.ok) {
      router.replace('/dashboard/canvas-flow');
      return;
    }
    const { data, isOwner: owner } = await res.json();
    if (data) {
      hasLoadedFlow.current = true;
      isDraftFlow.current = data.lifecycle_state === 'draft';
      setCurrentFlow(data);
      setConnectorConflict(false);
      setIsOwner(owner ?? true);
      setIsShared(data.is_shared ?? false);
      const loadedNodes = data.flow_data?.nodes ?? [];
      if ((owner ?? true) && !data.thumbnail_url && extractFlowThumbnailSource(loadedNodes)) {
        useFlowStore.getState().setDirty(true);
      }
    }
  }, [flowId, router, setCurrentFlow]);

  async function handleToggleShare() {
    const next = !isShared;
    setIsShared(next);
    await fetch(`/api/flows/${flowId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_shared: next }),
    });
  }

  async function handleFork(clientId: string) {
    setIsForking(true);
    try {
      const res = await fetch(`/api/flows/${flowId}/fork`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: clientId }) });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error ?? 'Could not fork flow.');
      const forkedId = result.flowId;
      setChoosingForkClient(false);
      router.push(`/dashboard/canvas-flow/${forkedId}`);
    } finally {
      setIsForking(false);
    }
  }

  useEffect(() => {
    async function checkTestUser() {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      const { data: profile } = await supabase
        .from('profiles')
        .select('is_test_user')
        .eq('id', user.id)
        .single();
      if (profile?.is_test_user) setIsTestUser(true);
    }
    checkTestUser();
  }, [supabase]);

  useEffect(() => {
    isDraftFlow.current = false;
    hasLoadedFlow.current = false;
    discardRequested.current = false;
  }, [flowId]);

  useEffect(() => {
    latestNodes.current = nodes;
  }, [nodes]);

  useEffect(() => {
    if (currentFlow?.lifecycle_state === 'active') isDraftFlow.current = false;
  }, [currentFlow]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => { void loadFlow(); }, 0);
    return () => {
      window.clearTimeout(timeoutId);
      setCurrentFlow(null);
    };
  }, [loadFlow, setCurrentFlow]);

  const saveFlow = useCallback(async (): Promise<boolean> => {
    const snapshot = useFlowStore.getState();
    if (!snapshot.currentFlow || !snapshot.isDirty || snapshot.isSaving || !isOwner || connectorConflict) return false;

    const snapshotNodes = snapshot.nodes;
    const snapshotEdges = snapshot.edges;
    const shouldActivate = snapshot.currentFlow.lifecycle_state === 'draft'
      && shouldActivateFlow(snapshotNodes);
    const thumbnailSource = extractFlowThumbnailSource(snapshotNodes);
    if (thumbnailAttempts.current.sourceUrl !== thumbnailSource) {
      thumbnailAttempts.current = { sourceUrl: thumbnailSource, failures: 0 };
    }

    setSaving(true);
    let thumbnailRef: string | null = null;
    try {
      if (thumbnailSource) {
        try {
          thumbnailRef = await createFlowThumbnail(snapshotNodes, flowId);
          thumbnailAttempts.current.failures = 0;
        } catch (error) {
          thumbnailAttempts.current.failures += 1;
          console.error('[CanvasFlow] Thumbnail generation failed:', error);
        }
      }

      const response = await fetch(`/api/flows/${flowId}/autosave`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseNodes: snapshot.currentFlow.flow_data.nodes.map(({ id, data }) => ({ id, data })),
          baseMcpRevision: mcpGraphRevision(snapshot.currentFlow.flow_data),
          flowData: {
            nodes: snapshotNodes.map((node) => ({
              id: node.id, type: node.type, position: node.position,
              data: canonicalizeGcsValue(node.data), parentId: node.parentId, style: node.style,
            })),
            edges: snapshotEdges, viewport: { x: 0, y: 0, zoom: 1 },
          },
          ...(!thumbnailSource ? { thumbnailUrl: null } : thumbnailRef ? { thumbnailUrl: thumbnailRef } : {}),
        }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          const conflict = await response.json().catch(() => null);
          if (conflict?.code === 'mcp_revision_conflict') {
            setConnectorConflict(true);
            return false;
          }
        }
        throw new Error(`Could not save canvas (${response.status})`);
      }
      const saved = await response.json() as { flowData: FlowData; updatedAt: string; lifecycle: 'active' | 'draft' };
      const beforeMerge = useFlowStore.getState();
      const snapshotIsCurrent = beforeMerge.nodes === snapshotNodes && beforeMerge.edges === snapshotEdges;
      if (beforeMerge.currentFlow?.id === flowId) {
        useFlowStore.setState({
          nodes: mergeGenerationNodes(beforeMerge.nodes, saved.flowData.nodes as typeof snapshotNodes, snapshotNodes),
          currentFlow: { ...beforeMerge.currentFlow, flow_data: saved.flowData,
            updated_at: saved.updatedAt, lifecycle_state: saved.lifecycle },
        });
      }

      if (thumbnailRef || !thumbnailSource || shouldActivate) {
        useFlowStore.setState((state) => ({
          currentFlow: state.currentFlow
            ? {
                ...state.currentFlow,
                ...(thumbnailRef || !thumbnailSource
                  ? { thumbnail_url: thumbnailRef ?? null }
                  : {}),
                ...(shouldActivate ? { lifecycle_state: 'active' as const } : {}),
              }
            : null,
        }));
      }

      if (shouldActivate) isDraftFlow.current = false;

      const shouldRetryThumbnail = !!thumbnailSource
        && !thumbnailRef
        && thumbnailAttempts.current.failures < 3;
      if (snapshotIsCurrent && !shouldRetryThumbnail) setDirty(false);
      setLastSaved(new Date());
      return snapshotIsCurrent && !shouldRetryThumbnail;
    } catch (error) {
      console.error('[CanvasFlow] Save failed:', error);
      return false;
    } finally {
      setSaving(false);
    }
  }, [connectorConflict, flowId, isOwner, setDirty, setLastSaved, setSaving]);

  // Promote a draft as soon as it gains meaningful content, a media upload, or
  // its first node. The state changes in the same database update as flow_data.
  useEffect(() => {
    if (
      !currentFlow
      || !hasLoadedFlow.current
      || currentFlow.lifecycle_state !== 'draft'
      || !shouldActivateFlow(nodes)
      || !isDirty
      || isSaving
    ) {
      return;
    }

    void saveFlow();
  }, [currentFlow, isDirty, isSaving, nodes, saveFlow]);

  const discardAbandonedFlow = useCallback(async (
    keepalive = false,
  ): Promise<'discarded' | 'keep' | 'failed'> => {
    if (
      !hasLoadedFlow.current
      || !isDraftFlow.current
      || !shouldDiscardAbandonedFlow(latestNodes.current)
    ) {
      return 'keep';
    }
    if (discardRequested.current) return 'failed';

    discardRequested.current = true;
    try {
      const response = await fetch(`/api/flows/${flowId}`, {
        method: 'DELETE',
        keepalive,
      });

      if (response.ok || response.status === 404) {
        isDraftFlow.current = false;
        return 'discarded';
      }

      // The server is the final guard against deleting a promoted Flow.
      if (response.status === 409) {
        isDraftFlow.current = false;
        return 'keep';
      }

      console.error(`[CanvasFlow] Failed to discard abandoned flow (${response.status})`);
      discardRequested.current = false;
      return 'failed';
    } catch (error) {
      console.error('[CanvasFlow] Failed to discard abandoned flow:', error);
      discardRequested.current = false;
      return 'failed';
    }
  }, [flowId]);

  const saveNow = useCallback(async () => {
    await waitForCanvasSave();
    if (useFlowStore.getState().currentFlow?.id === flowId) await saveFlow();
  }, [flowId, saveFlow]);

  const prepareToExit = useCallback(async (): Promise<boolean> => {
    await waitForCanvasSave();
    const discardResult = await discardAbandonedFlow();
    if (discardResult === 'discarded') return true;
    if (discardResult === 'failed') return false;

    const snapshot = useFlowStore.getState();
    if (snapshot.isDirty && !(await saveFlow())) return false;
    return !useFlowStore.getState().isDirty;
  }, [discardAbandonedFlow, saveFlow]);

  // Cover browser back/refresh, closing the tab, and navigation through the
  // surrounding dashboard rather than the editor breadcrumb.
  useEffect(() => {
    const handlePageHide = () => {
      void discardAbandonedFlow(true);
    };

    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      void discardAbandonedFlow(true);
    };
  }, [discardAbandonedFlow]);

  const thumbnailSource = extractFlowThumbnailSource(nodes);

  // Persist new image outputs immediately so route changes cannot cancel the debounce.
  useEffect(() => {
    if (!currentFlow) return;
    const sourceChanged = previousThumbnailSource.current !== undefined
      && previousThumbnailSource.current !== thumbnailSource;
    const needsRepair = !currentFlow.thumbnail_url && !!thumbnailSource;

    // Keep the previous source while a save is active so a newer output is
    // detected and persisted as soon as that older save finishes.
    if (isSaving) return;
    previousThumbnailSource.current = thumbnailSource;
    if (!isDirty || (!sourceChanged && !needsRepair)) return;
    const timer = window.setTimeout(() => { void saveFlow(); }, 0);
    return () => window.clearTimeout(timer);
  }, [currentFlow, isDirty, isSaving, saveFlow, thumbnailSource]);

  // Auto-save debounced — also extracts and saves thumbnail.
  useEffect(() => {
    if (!isDirty || !currentFlow || !isOwner || isSaving) return;
    const timer = window.setTimeout(() => { void saveFlow(); }, AUTOSAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [currentFlow, edges, isDirty, isOwner, isSaving, nodes, saveFlow]);

  // Ctrl+S
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        if (isDirty) void saveFlow();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDirty, saveFlow]);

  return (
    <FlowClientGate flow={currentFlow?.id === flowId ? currentFlow : null} isOwner={isOwner}
      onCancel={() => router.push('/dashboard/canvas-flow')}
      onClientAssigned={client => {
        useFlowStore.setState(state => ({ currentFlow: state.currentFlow?.id === flowId
          ? { ...state.currentFlow, client_id: client.id, client: { id: client.id, name: client.name } }
          : state.currentFlow }));
      }}>
    <ReactFlowProvider>
      <div className="relative w-full h-full">
        <TopBar
          flowId={flowId}
          isOwner={isOwner}
          isShared={isShared}
          onToggleShare={handleToggleShare}
          onSave={saveFlow}
          onExit={prepareToExit}
        />

        {connectorConflict && (
          <div role="alert" className="absolute top-20 left-1/2 -translate-x-1/2 z-20 max-w-xl w-[calc(100%-2rem)] flex items-center gap-4 px-4 py-3 rounded-xl text-sm"
            style={{ background: 'var(--color-bg-elevated)', border: 'var(--border-default)', boxShadow: 'var(--shadow-node)', color: 'var(--color-white)' }}>
            <p className="flex-1">Claude updated this flow. Saving is paused to protect those changes. Your unsaved edits are still in this tab.</p>
            <button type="button" className="shrink-0 px-3 py-2 rounded-lg text-xs font-medium"
              style={{ background: 'var(--color-accent)', color: '#fff' }}
              onClick={() => {
                if (window.confirm('Reload the saved flow? Unsaved edits in this tab will be discarded.')) void loadFlow();
              }}>Reload saved flow</button>
          </div>
        )}

        {/* Banner shown to non-owners viewing a shared flow */}
        {!isOwner && (
          <div
            className="absolute top-20 left-1/2 -translate-x-1/2 z-10 flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm pointer-events-auto"
            style={{
              background: 'var(--color-bg-elevated)',
              border: 'var(--border-default)',
              boxShadow: 'var(--shadow-node)',
            }}
          >
            <span style={{ color: 'var(--color-white-muted)' }}>
              Viewing <span style={{ color: 'var(--color-white)' }}>{currentFlow?.title ?? 'this flow'}</span>
            </span>
            <div className="w-px h-4" style={{ background: 'var(--color-white-subtle)' }} />
            <button
              onClick={() => setChoosingForkClient(true)}
              disabled={isForking}
              className="flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-medium transition-all disabled:opacity-50"
              style={{ background: 'var(--color-accent)', color: '#fff' }}
            >
              {isForking ? 'Forking...' : 'Fork to my workspace'}
            </button>
          </div>
        )}

        {choosingForkClient && <ClientPickerDialog title="Choose a client for your copy"
          description="The copied flow and its new generations will belong to this client."
          submitLabel="Fork flow" onCancel={() => setChoosingForkClient(false)}
          onSubmit={client => handleFork(client.id)} />}
        <CanvasSaveContext.Provider value={saveNow}>
          <FlowCanvas isTestUser={isTestUser} readOnly={!isOwner} focusNodeId={focusNodeId} />
        </CanvasSaveContext.Provider>
      </div>
    </ReactFlowProvider>
    </FlowClientGate>
  );
}
