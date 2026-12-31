import type { StoreApi } from 'zustand'
import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type WorkflowBlueprintDefinition,
  type WorkflowErrorCode
} from '../../../../../shared/workflow/workflow-types'
import { createIdempotencyKey, workflowRpcClient } from '../rpc/workflow-rpc-client'
import {
  createEmptyDraftBlueprint,
  DRAFT_BLUEPRINT_ID,
  extractBlueprintDefinition
} from '../utils/blueprint-distill'
import {
  loadLastWorkspaceBinding,
  normalizeBlueprintWorkspaceBinding,
  saveLastWorkspaceBinding
} from '../utils/workspace-probe'
import {
  isBlueprintPlanRunningStatus,
  markBlueprintPlanConsumed,
  projectSelectedBlueprintPlan
} from './orchestrator-blueprint-ai-actions'
import {
  createBlueprintEditActions,
  mergeStagesWithEmptySlots,
  resetBlueprintActionQueues
} from './orchestrator-blueprint-edit-actions'
import { deleteBlueprintGroupNow, deleteBlueprintNow } from './orchestrator-blueprint-delete'
import {
  blueprintRunsGeneration,
  nextBlueprintRunsGeneration
} from './orchestrator-blueprint-run-generation'
import {
  applyGateDecision,
  executeRecoverBlueprintNode,
  executeRestoreBuiltinBlueprints
} from './orchestrator-gate-sync'
import { omitPendingBlueprintDeletes } from './orchestrator-optimistic-deletes'
import type { OrchestratorNotice, OrchestratorStore } from './orchestrator-types'

export { mergeStagesWithEmptySlots, resetBlueprintActionQueues }

type BlueprintActionDeps = {
  get: StoreApi<OrchestratorStore>['getState']
  set: StoreApi<OrchestratorStore>['setState']
  withActionGuard: (key: string, fn: () => Promise<boolean>) => Promise<boolean>
  makeNotice: (
    tone: OrchestratorNotice['tone'],
    text: string,
    code?: WorkflowErrorCode
  ) => OrchestratorNotice
  syncStreams: () => void
}

export function createBlueprintActions({
  get,
  set,
  withActionGuard,
  makeNotice,
  syncStreams
}: BlueprintActionDeps): ReturnType<typeof createBlueprintEditActions> &
  Pick<
    OrchestratorStore,
    | 'toggleRunPinned'
    | 'refreshBlueprintCatalog'
    | 'selectBlueprint'
    | 'startNewBlueprintDraft'
    | 'discardEmptyBlueprintDraft'
    | 'setBlueprintWorkspaceBinding'
    | 'setActiveOrcaWorkspaceBinding'
    | 'createBlueprintGroup'
    | 'updateBlueprintGroup'
    | 'deleteBlueprintGroup'
    | 'createBlueprint'
    | 'deleteBlueprint'
    | 'restoreBuiltinBlueprints'
    | 'runBlueprint'
    | 'loadBlueprintRuns'
    | 'selectBlueprintRun'
    | 'setBlueprintRunHistoryOpen'
    | 'openBlueprintNodeDrawer'
    | 'closeBlueprintNodeDrawer'
    | 'setBlueprintNodeDrawerTab'
    | 'decideBlueprintGate'
    | 'recoverBlueprintNode'
  > {
  const editActions = createBlueprintEditActions({ get, set, makeNotice })

  return {
    ...editActions,

    toggleRunPinned: async (runId, pinned) =>
      await withActionGuard(`pin:${runId}`, async () => {
        const res = await workflowRpcClient.setRunPinned({ runId, pinned })
        if (!res.ok) {
          set({ notice: makeNotice('error', res.message, res.code) })
          return false
        }
        set((state) => ({
          runs: state.runs.map((r) => (r.runId === runId ? { ...r, pinned } : r))
        }))
        void get().refreshRuns()
        return true
      }),

    refreshBlueprintCatalog: async () => {
      set({ blueprintsLoading: true })
      try {
        const [groupRes, bpRes] = await Promise.all([
          workflowRpcClient.listBlueprintGroups(),
          workflowRpcClient.listBlueprints({})
        ])
        const groups = groupRes.groups ?? []
        const fetchedBlueprints = omitPendingBlueprintDeletes(bpRes.blueprints ?? [])
        const builtinExamplesRemoved = (bpRes.dismissedBuiltinCount ?? 0) > 0
        const state = get()
        const existingById = new Map(state.blueprints.map((b) => [b.blueprintId, b]))
        const blueprints = fetchedBlueprints.map((fetched) => {
          const local = existingById.get(fetched.blueprintId)
          return local && local.revision > fetched.revision ? local : fetched
        })
        const currentSelected = state.selectedBlueprintId
        const keepingDraft = currentSelected === DRAFT_BLUEPRINT_ID && Boolean(state.draftBlueprint)
        const stillExists = currentSelected
          ? blueprints.some((b) => b.blueprintId === currentSelected)
          : false
        const nextSelectedId = keepingDraft
          ? DRAFT_BLUEPRINT_ID
          : stillExists
            ? currentSelected
            : (blueprints[0]?.blueprintId ?? null)

        set({
          blueprintGroups: groups,
          blueprints,
          builtinExamplesRemoved,
          blueprintsLoading: false,
          selectedBlueprintId: nextSelectedId
        })
        if (nextSelectedId && nextSelectedId !== DRAFT_BLUEPRINT_ID) {
          await get().loadBlueprintRuns(nextSelectedId)
        }
      } catch (err) {
        set({
          blueprintsLoading: false,
          notice: makeNotice('error', err instanceof Error ? err.message : '加载工作模式目录失败')
        })
      }
    },

    selectBlueprint: async (blueprintId) => {
      if (blueprintId === DRAFT_BLUEPRINT_ID) {
        set((state) => ({
          selectedBlueprintId: DRAFT_BLUEPRINT_ID,
          selectedBlueprintNodeId: null,
          blueprintRunHistoryOpen: false,
          blueprintAiPreview: null,
          blueprintAutoSaveStatus: 'idle',
          ...projectSelectedBlueprintPlan(DRAFT_BLUEPRINT_ID, state.blueprintPlanTasksById)
        }))
        syncStreams()
        void get().rehydrateBlueprintPlanStatuses(DRAFT_BLUEPRINT_ID)
        return
      }
      const prevDraft = get().draftBlueprint
      const draftTask = get().blueprintPlanTasksById[DRAFT_BLUEPRINT_ID]
      const keepDraftForTask = Boolean(
        draftTask &&
        (isBlueprintPlanRunningStatus(draftTask.status) || draftTask.status === 'failed')
      )
      const shouldDropDraft = Boolean(
        prevDraft && prevDraft.stages.length === 0 && !keepDraftForTask
      )
      set((state) => ({
        draftBlueprint: shouldDropDraft ? null : state.draftBlueprint,
        selectedBlueprintId: blueprintId,
        selectedBlueprintNodeId: null,
        blueprintRunHistoryOpen: false,
        blueprintAiPreview: null,
        blueprintAutoSaveStatus: 'idle',
        ...projectSelectedBlueprintPlan(blueprintId, state.blueprintPlanTasksById),
        activeBlueprintRunIdByBlueprintId: {
          ...state.activeBlueprintRunIdByBlueprintId,
          [blueprintId]: null
        }
      }))
      await get().loadBlueprintRuns(blueprintId)
      syncStreams()
      void get().rehydrateBlueprintPlanStatuses(blueprintId)
    },

    startNewBlueprintDraft: (preferredGroupId) => {
      const state = get()
      const returnId =
        state.selectedBlueprintId && state.selectedBlueprintId !== DRAFT_BLUEPRINT_ID
          ? state.selectedBlueprintId
          : state.draftReturnBlueprintId
      const existingDraftTask = state.blueprintPlanTasksById[DRAFT_BLUEPRINT_ID]
      if (existingDraftTask && isBlueprintPlanRunningStatus(existingDraftTask.status)) {
        set({
          draftReturnBlueprintId: returnId,
          selectedBlueprintId: DRAFT_BLUEPRINT_ID,
          selectedBlueprintNodeId: null,
          blueprintRunHistoryOpen: false,
          blueprintAiPreview: null,
          ...projectSelectedBlueprintPlan(DRAFT_BLUEPRINT_ID, state.blueprintPlanTasksById)
        })
        return
      }
      if (state.draftBlueprint && state.draftBlueprint.stages.length === 0) {
        set({
          draftReturnBlueprintId: returnId,
          selectedBlueprintId: DRAFT_BLUEPRINT_ID,
          selectedBlueprintNodeId: null,
          blueprintRunHistoryOpen: false,
          blueprintAiPreview: null,
          ...projectSelectedBlueprintPlan(DRAFT_BLUEPRINT_ID, state.blueprintPlanTasksById)
        })
        return
      }
      if (existingDraftTask) {
        markBlueprintPlanConsumed(existingDraftTask.planId)
      }
      const nextTasksById = { ...state.blueprintPlanTasksById }
      delete nextTasksById[DRAFT_BLUEPRINT_ID]
      const currentBp = state.blueprints.find((b) => b.blueprintId === state.selectedBlueprintId)
      const resolvedGroupId =
        preferredGroupId !== undefined && preferredGroupId !== null
          ? preferredGroupId
          : currentBp && state.blueprintGroups.some((g) => g.groupId === currentBp.groupId)
            ? currentBp.groupId
            : UNGROUPED_BLUEPRINT_GROUP_ID
      const seedBinding = normalizeBlueprintWorkspaceBinding(
        loadLastWorkspaceBinding() ?? state.activeOrcaWorkspaceBinding
      )
      set({
        draftBlueprint: createEmptyDraftBlueprint(
          resolvedGroupId,
          state.blueprints.map((b) => b.name),
          seedBinding
        ),
        draftReturnBlueprintId: returnId,
        selectedBlueprintId: DRAFT_BLUEPRINT_ID,
        selectedBlueprintNodeId: null,
        blueprintRunHistoryOpen: false,
        blueprintAiPreview: null,
        blueprintAutoSaveStatus: 'idle',
        ...projectSelectedBlueprintPlan(DRAFT_BLUEPRINT_ID, nextTasksById)
      })
      syncStreams()
    },

    discardEmptyBlueprintDraft: () => {
      const state = get()
      const draftTask = state.blueprintPlanTasksById[DRAFT_BLUEPRINT_ID]
      const isDraftPlanning = Boolean(
        state.blueprintAiPlanning?.blueprintId === DRAFT_BLUEPRINT_ID ||
        (draftTask && isBlueprintPlanRunningStatus(draftTask.status))
      )
      if (isDraftPlanning) {
        void get().cancelBlueprintAiPlan(DRAFT_BLUEPRINT_ID)
      } else if (draftTask) {
        markBlueprintPlanConsumed(draftTask.planId)
      }

      const nextTasksById = { ...get().blueprintPlanTasksById }
      delete nextTasksById[DRAFT_BLUEPRINT_ID]
      const nextEmptyStages = { ...get().blueprintEmptyStagesById }
      delete nextEmptyStages[DRAFT_BLUEPRINT_ID]

      const latest = get()
      const returnCandidate = latest.draftReturnBlueprintId
      const validReturnId =
        returnCandidate && latest.blueprints.some((b) => b.blueprintId === returnCandidate)
          ? returnCandidate
          : (latest.blueprints[0]?.blueprintId ?? null)
      const nextSelectedId =
        latest.selectedBlueprintId === DRAFT_BLUEPRINT_ID
          ? validReturnId
          : latest.selectedBlueprintId
      const switched = nextSelectedId !== latest.selectedBlueprintId

      set({
        draftBlueprint: null,
        draftReturnBlueprintId: null,
        selectedBlueprintId: nextSelectedId,
        selectedBlueprintNodeId: switched ? null : latest.selectedBlueprintNodeId,
        blueprintRunHistoryOpen: switched ? false : latest.blueprintRunHistoryOpen,
        blueprintAiPreview:
          latest.blueprintAiPreview?.blueprintId === DRAFT_BLUEPRINT_ID
            ? null
            : latest.blueprintAiPreview,
        blueprintEmptyStagesById: nextEmptyStages,
        ...projectSelectedBlueprintPlan(nextSelectedId, nextTasksById)
      })
      syncStreams()
      if (switched && nextSelectedId) {
        void get().loadBlueprintRuns(nextSelectedId)
        void get().rehydrateBlueprintPlanStatuses(nextSelectedId)
      }
    },

    setBlueprintWorkspaceBinding: async (binding, blueprintIdOverride) => {
      const targetId = blueprintIdOverride ?? get().selectedBlueprintId
      if (!targetId) {
        return false
      }
      const nextBinding = normalizeBlueprintWorkspaceBinding(binding)
      if (nextBinding) {
        saveLastWorkspaceBinding(nextBinding)
      }
      if (targetId === DRAFT_BLUEPRINT_ID) {
        set((state) =>
          state.draftBlueprint
            ? { draftBlueprint: { ...state.draftBlueprint, workspaceBinding: nextBinding } }
            : state
        )
        return true
      }
      const current = get().blueprints.find((b) => b.blueprintId === targetId)
      if (!current) {
        return false
      }
      const prevBinding = current.workspaceBinding ?? null
      set((state) => ({
        blueprints: state.blueprints.map((b) =>
          b.blueprintId === targetId ? { ...b, workspaceBinding: nextBinding } : b
        )
      }))
      const ok = await editActions.updateBlueprintDefinition(targetId, {
        ...extractBlueprintDefinition(current),
        workspaceBinding: nextBinding
      })
      if (!ok) {
        set((state) => ({
          blueprints: state.blueprints.map((b) =>
            b.blueprintId === targetId ? { ...b, workspaceBinding: prevBinding } : b
          )
        }))
      }
      return ok
    },

    setActiveOrcaWorkspaceBinding: (binding) => {
      set({ activeOrcaWorkspaceBinding: binding })
    },

    createBlueprintGroup: async (name, description = '') => {
      const trimmed = name.trim()
      if (!trimmed) {
        set({ notice: makeNotice('warning', '请输入分组名称。') })
        return false
      }
      const res = await workflowRpcClient.createBlueprintGroup({
        name: trimmed,
        description: description.trim()
      })
      if (!res.ok) {
        set({ notice: makeNotice('error', res.message, res.code) })
        return false
      }
      set({ notice: makeNotice('success', `已新建分组「${res.data.group.name}」`) })
      await get().refreshBlueprintCatalog()
      return true
    },

    updateBlueprintGroup: async (groupId, patch) => {
      const res = await workflowRpcClient.updateBlueprintGroup({ groupId, ...patch })
      if (!res.ok) {
        set({ notice: makeNotice('error', res.message, res.code) })
        return false
      }
      await get().refreshBlueprintCatalog()
      return true
    },

    deleteBlueprintGroup: (groupId) => deleteBlueprintGroupNow(groupId, { get, set, makeNotice }),

    createBlueprint: async (definition: WorkflowBlueprintDefinition) => {
      const res = await workflowRpcClient.createBlueprint(definition)
      if (!res.ok) {
        set({ notice: makeNotice('error', res.message, res.code) })
        return null
      }
      const created = res.data.blueprint
      set((state) => ({
        draftBlueprint: null,
        blueprints: state.blueprints.some((b) => b.blueprintId === created.blueprintId)
          ? state.blueprints.map((b) => (b.blueprintId === created.blueprintId ? created : b))
          : [...state.blueprints, created],
        selectedBlueprintId: created.blueprintId,
        selectedBlueprintNodeId: null,
        blueprintRunHistoryOpen: false,
        blueprintAiPreview: null,
        blueprintAutoSaveStatus: 'saved',
        activeBlueprintRunIdByBlueprintId: {
          ...state.activeBlueprintRunIdByBlueprintId,
          [created.blueprintId]: null
        }
      }))
      return created
    },

    deleteBlueprint: (blueprintId) =>
      deleteBlueprintNow(blueprintId, { get, set, makeNotice, syncStreams }),

    runBlueprint: async (blueprintId, inputs, repoPath, session) =>
      await withActionGuard(`bp_run:${blueprintId}`, async () => {
        const res = await workflowRpcClient.runBlueprint({
          blueprintId,
          inputs,
          repoPath: repoPath?.trim() ? repoPath.trim() : null,
          idempotencyKey: createIdempotencyKey('bprun'),
          ...(session?.continueFromRunId ? { continueFromRunId: session.continueFromRunId } : {}),
          ...(session?.replyToRunId ? { replyToRunId: session.replyToRunId } : {})
        })
        if (!res.ok) {
          set({ notice: makeNotice('error', res.message, res.code) })
          return false
        }
        const { snapshot } = res.data
        set((state) => ({
          activeBlueprintRunIdByBlueprintId: {
            ...state.activeBlueprintRunIdByBlueprintId,
            [blueprintId]: snapshot.run.runId
          },
          blueprintNodeDrawerTab: 'live',
          snapshotsByRunId: {
            ...state.snapshotsByRunId,
            [snapshot.run.runId]: {
              snapshot,
              lastSeq: snapshot.latestSeq,
              liveLogsByNode: {},
              activities: []
            }
          },
          notice: makeNotice('success', `已启动工作流「${snapshot.run.title}」`)
        }))
        syncStreams()
        void get().loadBlueprintRuns(blueprintId)
        return true
      }),

    loadBlueprintRuns: async (blueprintId) => {
      if (blueprintId === DRAFT_BLUEPRINT_ID) {
        return
      }
      const generation = nextBlueprintRunsGeneration(blueprintId)
      try {
        const res = await workflowRpcClient.listBlueprintRuns({ blueprintId, limit: 50, offset: 0 })
        if (blueprintRunsGeneration(blueprintId) !== generation) {
          return
        }
        set((state) => ({
          blueprintRunsByBlueprintId: {
            ...state.blueprintRunsByBlueprintId,
            [blueprintId]: res.runs ?? []
          }
        }))
      } catch {
        // Keep previous cached list if transient RPC fails
      }
    },

    selectBlueprintRun: async (blueprintId, runId) => {
      set((state) => ({
        activeBlueprintRunIdByBlueprintId: {
          ...state.activeBlueprintRunIdByBlueprintId,
          [blueprintId]: runId
        },
        blueprintNodeDrawerTab: runId ? 'live' : 'config',
        blueprintRunHistoryOpen: false
      }))
      if (runId) {
        await get().loadRunSnapshot(runId, { forceAuthoritative: true })
        const selectedNodeId = get().selectedBlueprintNodeId
        if (selectedNodeId) {
          void get().loadNodeDetail(runId, selectedNodeId)
        }
      }
      syncStreams()
    },

    setBlueprintRunHistoryOpen: (open) => {
      set({ blueprintRunHistoryOpen: open })
      const bpId = get().selectedBlueprintId
      if (open && bpId && bpId !== DRAFT_BLUEPRINT_ID) {
        void get().loadBlueprintRuns(bpId)
      }
    },

    openBlueprintNodeDrawer: (nodeId, tab) => {
      const state = get()
      const bpId = state.selectedBlueprintId
      const activeRunId = bpId ? state.activeBlueprintRunIdByBlueprintId[bpId] : null
      set({
        selectedBlueprintNodeId: nodeId,
        blueprintNodeDrawerTab: tab ?? (activeRunId ? 'live' : 'config')
      })
      if (activeRunId) {
        void get().loadNodeDetail(activeRunId, nodeId)
      }
    },

    closeBlueprintNodeDrawer: () => set({ selectedBlueprintNodeId: null }),
    setBlueprintNodeDrawerTab: (tab) => set({ blueprintNodeDrawerTab: tab }),

    decideBlueprintGate: async (runId, nodeId, decision, comment, targetNodeId) =>
      await withActionGuard(`gate:${runId}:${nodeId}`, () =>
        applyGateDecision({ get, set, makeNotice }, runId, nodeId, decision, comment, targetNodeId)
      ),

    recoverBlueprintNode: async (args) =>
      await withActionGuard(`recover:${args.runId}:${args.nodeId}`, () =>
        executeRecoverBlueprintNode({ get, set, makeNotice }, args)
      ),

    restoreBuiltinBlueprints: () => executeRestoreBuiltinBlueprints({ get, set, makeNotice })
  }
}
