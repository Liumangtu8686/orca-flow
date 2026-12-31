import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { useShallow } from '@/store/shallow'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import { chunksForAttempt } from '../../../../../shared/workflow/blueprint-live-attempt'
import type { WorkflowRunListItem } from '../../../../../shared/workflow/workflow-types'
import { mergeStagesWithEmptySlots } from '../store/orchestrator-blueprint-actions'
import { nodeDetailKey, useWorkflowOrchestratorStore } from '../store/orchestrator-store'
import type { BlueprintCanvasViewMode } from '../utils/blueprint-canvas-layout'
import { DRAFT_BLUEPRINT_ID } from '../utils/blueprint-distill'
import {
  deriveHeaderWorkspaceBinding,
  resolveActiveOrcaWorkspaceBinding,
  resolveBlueprintWorkspaceBinding
} from '../utils/workspace-probe'
import { deriveStalledNodeForRun } from '../store/orchestrator-gate-sync'
import { BlueprintNodeDrawer } from './BlueprintNodeDrawer'
import { BlueprintRunHistoryDrawer } from './BlueprintRunHistoryDrawer'
import { BlueprintRunCommandFooter, type StallRescuePayload } from './BlueprintStallRescueBar'
import { BlueprintStateMachineCanvas } from './BlueprintStateMachineCanvas'
import { BlueprintWorkspaceHeader } from './BlueprintWorkspaceHeader'
import { onBlankCanvasClick, stalledDrawerSignature } from './blueprint-canvas-dismiss'
import {
  BlueprintStageEditComposer,
  BlueprintWorkspaceEmptySelection,
  findBlueprintNodeEntry
} from './BlueprintWorkspacePanels'
import {
  deriveWaitingGateNodes,
  isLiveSessionRun,
  sessionFollowUp,
  sessionPhaseFor,
  sessionTurnsFor,
  sessionViewMode
} from '../utils/session-chrome'

const EMPTY_BLUEPRINT_RUNS: WorkflowRunListItem[] = []
const EMPTY_LIVE_LOGS: Record<string, { chunk: string; attemptSeq?: number }[]> = {}

export function BlueprintWorkspaceStage(): React.JSX.Element {
  const {
    blueprints,
    draftBlueprint,
    selectedBlueprintId,
    emptyStagesById,
    aiPlanning,
    aiPlanTask,
    aiPreview,
    autoSaveStatus,
    activeRunIdByBp,
    runsByBp,
    snapshotsByRunId,
    nodeDetailsByKey,
    clis,
    inFlightActions,
    historyOpen,
    selectedNodeId,
    drawerTab,
    setHistoryOpen,
    setBlueprintWorkspaceBinding,
    setActiveOrcaWorkspaceBinding,
    selectBlueprintRun,
    closeNodeDrawer,
    loadNodeDetail,
    runBlueprint,
    cancelRun,
    decideBlueprintGate,
    recoverBlueprintNode,
    ...actions
  } = useWorkflowOrchestratorStore(
    useShallow((s) => ({
      blueprints: s.blueprints,
      draftBlueprint: s.draftBlueprint,
      selectedBlueprintId: s.selectedBlueprintId,
      emptyStagesById: s.blueprintEmptyStagesById,
      aiPlanning: s.blueprintAiPlanning,
      aiPlanTask: s.blueprintAiPlanTask,
      aiPreview: s.blueprintAiPreview,
      autoSaveStatus: s.blueprintAutoSaveStatus,
      activeRunIdByBp: s.activeBlueprintRunIdByBlueprintId,
      runsByBp: s.blueprintRunsByBlueprintId,
      snapshotsByRunId: s.snapshotsByRunId,
      nodeDetailsByKey: s.nodeDetailsByKey,
      clis: s.clis,
      inFlightActions: s.inFlightActions,
      historyOpen: s.blueprintRunHistoryOpen,
      selectedNodeId: s.selectedBlueprintNodeId,
      drawerTab: s.blueprintNodeDrawerTab,
      setHistoryOpen: s.setBlueprintRunHistoryOpen,
      setBlueprintWorkspaceBinding: s.setBlueprintWorkspaceBinding,
      setActiveOrcaWorkspaceBinding: s.setActiveOrcaWorkspaceBinding,
      selectBlueprintRun: s.selectBlueprintRun,
      openNodeDrawer: s.openBlueprintNodeDrawer,
      closeNodeDrawer: s.closeBlueprintNodeDrawer,
      loadNodeDetail: s.loadNodeDetail,
      setDrawerTab: s.setBlueprintNodeDrawerTab,
      renameBlueprint: s.renameBlueprint,
      addBlueprintNode: s.addBlueprintNode,
      addBlueprintStage: s.addBlueprintStage,
      renameBlueprintStage: s.renameBlueprintStage,
      removeBlueprintNode: s.removeBlueprintNode,
      removeBlueprintEmptyStage: s.removeBlueprintEmptyStage,
      draftBlueprintWithAi: s.draftBlueprintWithAi,
      previewAdjustBlueprintWithAi: s.previewAdjustBlueprintWithAi,
      applyBlueprintAiPreview: s.applyBlueprintAiPreview,
      clearBlueprintAiPreview: s.clearBlueprintAiPreview,
      cancelBlueprintAiPlan: s.cancelBlueprintAiPlan,
      updateBlueprintNode: s.updateBlueprintNode,
      updateNodeConfig: s.updateNodeConfig,
      runBlueprint: s.runBlueprint,
      cancelRun: s.cancelRun,
      decideBlueprintGate: s.decideBlueprintGate,
      recoverBlueprintNode: s.recoverBlueprintNode,
      deleteRunThread: s.deleteRunThread,
      startNewBlueprintDraft: s.startNewBlueprintDraft
    }))
  )
  const activeOrcaWorkspace = useAppStoreFields(
    [
      'repos',
      'activeRepoId',
      'activeWorktreeId',
      'activeWorkspaceExecutionHostId',
      'folderWorkspaces'
    ],
    useShallow(resolveActiveOrcaWorkspaceBinding)
  )

  useEffect(() => {
    setActiveOrcaWorkspaceBinding(activeOrcaWorkspace)
  }, [activeOrcaWorkspace, setActiveOrcaWorkspaceBinding])

  const [overlayDismissNonce, setOverlayDismissNonce] = useState(0)
  const [dismissedStalledSignature, setDismissedStalledSignature] = useState<string | null>(null)

  const blueprint =
    selectedBlueprintId === DRAFT_BLUEPRINT_ID
      ? draftBlueprint
      : (blueprints.find((b) => b.blueprintId === selectedBlueprintId) ?? null)

  const blueprintId = blueprint?.blueprintId ?? ''
  const isDraft = blueprintId === DRAFT_BLUEPRINT_ID
  const activeRunId =
    blueprint && !isDraft ? (activeRunIdByBp[blueprint.blueprintId] ?? null) : null
  const snapshot = activeRunId ? (snapshotsByRunId[activeRunId]?.snapshot ?? null) : null
  const liveLogsByNode = activeRunId
    ? (snapshotsByRunId[activeRunId]?.liveLogsByNode ?? EMPTY_LIVE_LOGS)
    : EMPTY_LIVE_LOGS
  const blueprintRuns =
    blueprint && !isDraft
      ? (runsByBp[blueprint.blueprintId] ?? EMPTY_BLUEPRINT_RUNS)
      : EMPTY_BLUEPRINT_RUNS

  const liveRunItem = useMemo(
    () => blueprintRuns.find((run) => isLiveSessionRun(run)) ?? null,
    [blueprintRuns]
  )

  const sessionTurns = useMemo(
    () => sessionTurnsFor(snapshot, blueprintRuns),
    [snapshot, blueprintRuns]
  )
  const waitingGateCount = snapshot
    ? snapshot.nodes.filter(
        (node) => node.status === 'WaitingApproval' && node.approvalPhase === null
      ).length
    : 0
  const sessionPhase = snapshot ? sessionPhaseFor(snapshot, waitingGateCount) : null
  const viewMode: BlueprintCanvasViewMode = useMemo(
    () => sessionViewMode(snapshot, sessionTurns),
    [snapshot, sessionTurns]
  )

  const stalledEntry = useMemo(
    () =>
      viewMode === 'run_live' && snapshot && blueprint
        ? deriveStalledNodeForRun(snapshot, blueprint)
        : null,
    [viewMode, snapshot, blueprint]
  )
  const stalledSignature = stalledDrawerSignature(snapshot?.run.runId, stalledEntry?.runtime)
  const isStalledDrawerDismissed =
    stalledSignature !== null && dismissedStalledSignature === stalledSignature

  const handleCloseNodeDrawer = useCallback((): void => {
    setDismissedStalledSignature(stalledSignature)
    closeNodeDrawer()
  }, [closeNodeDrawer, stalledSignature])

  const dismissOverlays = useCallback((): void => {
    setOverlayDismissNonce((nonce) => nonce + 1)
    handleCloseNodeDrawer()
    setHistoryOpen(false)
  }, [handleCloseNodeDrawer, setHistoryOpen])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        isImeOwnedKeyboardEvent(event) ||
        document.querySelector('[role="dialog"]')
      ) {
        return
      }
      dismissOverlays()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dismissOverlays])

  const displayBlueprint = useMemo(() => {
    if (!blueprint || viewMode !== 'edit') {
      return blueprint
    }
    const emptySlots = emptyStagesById[blueprint.blueprintId]
    return emptySlots?.length
      ? { ...blueprint, stages: mergeStagesWithEmptySlots(blueprint.stages, emptySlots) }
      : blueprint
  }, [blueprint, emptyStagesById, viewMode])

  const watchedNode = snapshot?.nodes.find((node) => node.nodeId === selectedNodeId)
  useEffect(() => {
    if (viewMode === 'edit' || !activeRunId || !selectedNodeId) {
      return
    }
    void loadNodeDetail(activeRunId, selectedNodeId)
  }, [
    viewMode,
    activeRunId,
    selectedNodeId,
    watchedNode?.status,
    watchedNode?.attemptSeq,
    loadNodeDetail
  ])

  const waitingGateNodes = useMemo(
    () => deriveWaitingGateNodes(snapshot, blueprint),
    [snapshot, blueprint]
  )

  if (!blueprint || !displayBlueprint) {
    return (
      <BlueprintWorkspaceEmptySelection onCreateDraft={() => actions.startNewBlueprintDraft()} />
    )
  }

  const effectiveBp =
    viewMode !== 'edit' && snapshot?.blueprintState?.blueprint
      ? snapshot.blueprintState.blueprint
      : displayBlueprint

  const selectedNodeEntry = findBlueprintNodeEntry(effectiveBp, selectedNodeId)
  const catalogNodeEntry = findBlueprintNodeEntry(blueprint, selectedNodeId)
  const selectedRuntime =
    viewMode !== 'edit' && selectedNodeEntry
      ? snapshot?.nodes.find((n) => n.nodeId === selectedNodeEntry.node.nodeId)
      : undefined

  const isEmptyCanvas = blueprint.stages.length === 0
  const totalCatalogNodes = blueprint.stages.reduce((sum, s) => sum + s.nodes.length, 0)
  const hasCanvasNodes = totalCatalogNodes > 0
  const submittingRun = Boolean(inFlightActions[`bp_run:${blueprint.blueprintId}`])
  const currentBlueprintBinding = resolveBlueprintWorkspaceBinding(blueprint)

  const submitSessionInstruction = (text: string, gateTargetNodeId?: string): void => {
    if (!snapshot || !blueprint || !sessionPhase) {
      return
    }
    const followUp = sessionFollowUp({
      snapshot,
      turns: sessionTurns,
      phase: sessionPhase,
      blueprint,
      text,
      gateNodeId: waitingGateNodes[0]?.runtime.nodeId ?? null
    })
    if (followUp.kind === 'gate_reject') {
      void decideBlueprintGate(
        followUp.runId,
        followUp.nodeId,
        'reject',
        followUp.comment,
        gateTargetNodeId
      )
    } else if (followUp.kind === 'run') {
      void runBlueprint(followUp.blueprintId, followUp.inputs, followUp.repoPath, followUp.session)
    }
  }

  const handleRecoverNode = (nodeId: string, payload: StallRescuePayload): Promise<boolean> =>
    snapshot
      ? recoverBlueprintNode({ runId: snapshot.run.runId, nodeId, ...payload })
      : Promise.resolve(false)

  const isAiAdjusting = aiPlanning?.kind === 'adjust' && aiPlanning.blueprintId === blueprintId
  const isAiDrafting = aiPlanning?.kind === 'draft' && aiPlanning.blueprintId === DRAFT_BLUEPRINT_ID
  const activeAdjustPlanTask =
    aiPlanTask?.kind === 'adjust' && aiPlanTask.blueprintId === blueprintId ? aiPlanTask : null
  const activeDraftPlanTask =
    aiPlanTask?.kind === 'draft' && aiPlanTask.blueprintId === DRAFT_BLUEPRINT_ID
      ? aiPlanTask
      : null
  const activePreview = aiPreview?.blueprintId === blueprintId ? aiPreview : null

  const headerWorkspaceBinding = deriveHeaderWorkspaceBinding(
    viewMode,
    snapshot,
    currentBlueprintBinding
  )

  return (
    <section
      data-testid="blueprint-workspace-stage"
      data-view-mode={viewMode}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[#0A0A0B]"
    >
      <BlueprintWorkspaceHeader
        blueprint={blueprint}
        viewMode={viewMode}
        isDraft={isDraft}
        isEmptyCanvas={isEmptyCanvas}
        autoSaveStatus={autoSaveStatus}
        liveRunItem={liveRunItem}
        snapshot={snapshot}
        workspaceBinding={headerWorkspaceBinding}
        onWorkspaceChange={(binding) => void setBlueprintWorkspaceBinding(binding)}
        isAiAdjusting={isAiAdjusting}
        aiAdjustPlanTask={activeAdjustPlanTask}
        activePreview={activePreview}
        onRenameBlueprint={(name) => void actions.renameBlueprint(blueprint.blueprintId, name)}
        onEnterLiveRun={(runId) => void selectBlueprintRun(blueprint.blueprintId, runId)}
        onBackToEdit={() => {
          dismissOverlays()
          void selectBlueprintRun(blueprint.blueprintId, null)
        }}
        onSelectTurn={(runId) => void selectBlueprintRun(blueprint.blueprintId, runId)}
        sessionTurns={sessionTurns}
        sessionPhase={sessionPhase}
        onPreviewAiAdjust={(prompt) =>
          void actions.previewAdjustBlueprintWithAi(blueprint.blueprintId, prompt)
        }
        onCancelAiPlan={() => void actions.cancelBlueprintAiPlan()}
        onDiscardPreview={actions.clearBlueprintAiPreview}
        onApplyPreview={actions.applyBlueprintAiPreview}
        overlayDismissNonce={overlayDismissNonce}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          data-testid="blueprint-dot-grid"
          data-stalled-drawer-dismissed={isStalledDrawerDismissed ? 'true' : 'false'}
          className="orca-blueprint-dot-grid relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          onClick={(event) => onBlankCanvasClick(event, dismissOverlays)}
        >
          <BlueprintStateMachineCanvas
            blueprint={displayBlueprint}
            snapshot={viewMode === 'edit' ? null : snapshot}
            viewMode={viewMode}
            clis={clis}
            nodeDetailsByKey={nodeDetailsByKey}
            selectedNodeId={selectedNodeId}
            inFlightActions={inFlightActions}
            aiDraftPlanning={isAiDrafting}
            aiDraftPlanTask={activeDraftPlanTask}
            onDraftWithAi={(instruction) => void actions.draftBlueprintWithAi(instruction)}
            onCancelAiDraft={() => void actions.cancelBlueprintAiPlan()}
            onSelectNode={(nodeId) => {
              setDismissedStalledSignature(null)
              actions.openNodeDrawer(nodeId)
            }}
            onAddNode={(stageId) => void actions.addBlueprintNode(blueprint.blueprintId, stageId)}
            onAddStage={(insertIndex) =>
              void actions.addBlueprintStage(blueprint.blueprintId, insertIndex)
            }
            onRenameStage={(stageId, title) =>
              void actions.renameBlueprintStage(blueprint.blueprintId, stageId, title)
            }
            onDeleteNode={(stageId, nodeId) =>
              void actions.removeBlueprintNode(blueprint.blueprintId, stageId, nodeId)
            }
            onDeleteEmptyStage={(stageId) =>
              actions.removeBlueprintEmptyStage(blueprint.blueprintId, stageId)
            }
            onDecideGate={(nodeId, decision, comment) => {
              if (snapshot) {
                void decideBlueprintGate(snapshot.run.runId, nodeId, decision, comment)
              }
            }}
            onBackgroundClick={dismissOverlays}
            liveLogsByNode={liveLogsByNode}
          />

          {viewMode === 'edit' ? (
            hasCanvasNodes ? (
              <div data-canvas-interactive="true" className="shrink-0">
                <BlueprintStageEditComposer
                  blueprint={blueprint}
                  currentBlueprintBinding={currentBlueprintBinding}
                  submittingRun={submittingRun}
                  onRunBlueprint={runBlueprint}
                  onWorkspaceChange={(binding) => void setBlueprintWorkspaceBinding(binding)}
                />
              </div>
            ) : null
          ) : snapshot && sessionPhase ? (
            <div data-canvas-interactive="true" className="shrink-0">
              <BlueprintRunCommandFooter
                blueprint={blueprint}
                snapshot={snapshot}
                sessionTurns={sessionTurns}
                sessionPhase={sessionPhase}
                stalledEntry={stalledEntry}
                waitingGateNode={waitingGateNodes[0] ?? null}
                submittingRun={submittingRun}
                recoverBusy={Boolean(
                  stalledEntry &&
                  inFlightActions[`recover:${snapshot.run.runId}:${stalledEntry.node.nodeId}`]
                )}
                onRecoverNode={handleRecoverNode}
                onInspectError={(nodeId) => {
                  setDismissedStalledSignature(null)
                  actions.setDrawerTab('live')
                  actions.openNodeDrawer(nodeId)
                }}
                onStop={() => void cancelRun(snapshot.run.runId)}
                onApprove={(nodeId) =>
                  void decideBlueprintGate(snapshot.run.runId, nodeId, 'approve')
                }
                onReturnLatest={(latestId) =>
                  void selectBlueprintRun(blueprint.blueprintId, latestId)
                }
                onSubmit={submitSessionInstruction}
              />
            </div>
          ) : null}
        </div>

        {selectedNodeEntry ? (
          <BlueprintNodeDrawer
            blueprint={blueprint}
            node={catalogNodeEntry?.node ?? selectedNodeEntry.node}
            stageIndex={catalogNodeEntry?.stageIndex ?? selectedNodeEntry.stageIndex}
            viewMode={viewMode}
            tab={drawerTab}
            onTabChange={actions.setDrawerTab}
            onClose={handleCloseNodeDrawer}
            snapshot={viewMode === 'edit' ? null : snapshot}
            runtime={selectedRuntime}
            detail={
              viewMode !== 'edit' && snapshot
                ? nodeDetailsByKey[nodeDetailKey(snapshot.run.runId, selectedNodeEntry.node.nodeId)]
                : undefined
            }
            clis={clis}
            autoSaveStatus={autoSaveStatus}
            canDelete={viewMode === 'edit' && totalCatalogNodes > 1 && Boolean(catalogNodeEntry)}
            onSaveNode={async (updatedNode) => {
              const saved = await actions.updateBlueprintNode(blueprint.blueprintId, updatedNode)
              const liveRuntime =
                viewMode === 'run_live'
                  ? snapshot?.nodes.find((n) => n.nodeId === updatedNode.nodeId)
                  : undefined
              const isStalledSelected =
                viewMode === 'run_live' &&
                Boolean(snapshot && liveRuntime) &&
                (liveRuntime!.status === 'Error' ||
                  (liveRuntime!.status === 'Paused' && !snapshot!.blueprintState?.pendingInput) ||
                  snapshot!.blueprintState?.circuitBreaker?.nodeId === updatedNode.nodeId)
              if (saved && isStalledSelected && snapshot) {
                const patch =
                  updatedNode.nodeKind === 'shell'
                    ? {
                        cliId: 'shell' as const,
                        model: null,
                        effort: null,
                        prompt: updatedNode.command
                      }
                    : updatedNode.nodeKind === 'ai'
                      ? {
                          cliId: updatedNode.cliId,
                          customCommandRef: updatedNode.customCommandRef ?? null,
                          model: updatedNode.model ?? null,
                          effort: updatedNode.effort ?? null,
                          prompt: updatedNode.prompt,
                          mcpPolicy: (updatedNode.readonly ? 'disabled' : 'inherit') as
                            | 'disabled'
                            | 'inherit'
                        }
                      : null
                if (patch) {
                  await actions.updateNodeConfig(snapshot.run.runId, updatedNode.nodeId, patch)
                }
              }
              return saved
            }}
            onDeleteNode={() => {
              if (catalogNodeEntry) {
                void actions.removeBlueprintNode(
                  blueprintId,
                  catalogNodeEntry.stageId,
                  catalogNodeEntry.node.nodeId
                )
              }
            }}
            liveChunks={chunksForAttempt(
              liveLogsByNode[selectedNodeEntry.node.nodeId] ?? [],
              selectedRuntime?.attemptSeq ?? 1
            )}
          />
        ) : null}
      </div>

      {historyOpen && !isDraft ? (
        <BlueprintRunHistoryDrawer
          blueprintName={blueprint.name}
          runs={blueprintRuns}
          activeRunId={activeRunId}
          onSelectRun={(runId) => void selectBlueprintRun(blueprint.blueprintId, runId)}
          onDeleteRun={(runId) => void actions.deleteRunThread(runId)}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}
    </section>
  )
}
