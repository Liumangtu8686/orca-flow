import type { StoreApi } from 'zustand'
import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type WorkflowBlueprint,
  type WorkflowBlueprintDefinition,
  type WorkflowPlanTaskSnapshot
} from '../../../../../shared/workflow/workflow-types'
import { attachAsyncWorkflowPlanStream, type AsyncPlanOutcome } from '../rpc/workflow-plan-runner'
import { createIdempotencyKey, workflowRpcClient } from '../rpc/workflow-rpc-client'
import { summarizeBlueprintForPlanner } from '../utils/blueprint-ai-planner'
import {
  DRAFT_BLUEPRINT_ID,
  extractBlueprintDefinition,
  sanitizeBlueprintStages
} from '../utils/blueprint-distill'
import { readCliQuotaHints } from '../utils/quota-hints'
import {
  activePlanStreamsByBpId,
  applyPersistedDraftState,
  applyPlanLogChunkPatch,
  applyPlanStatusEventPatch,
  applyRehydratedPlanSnapshots,
  buildAdjustPreviewFromPlanResult,
  buildBlueprintPlanGenerateParams,
  buildFailedPlanTaskPatch,
  buildFallbackDraftBlueprintDefinition,
  buildInitialBlueprintPlanTask,
  consumedPlanIds,
  detachAllBlueprintPlanStreams,
  isBlueprintPlanRunningStatus,
  markBlueprintPlanConsumed,
  projectSelectedBlueprintPlan,
  resetBlueprintAiStreamsForTests,
  type MakeNoticeFn
} from './orchestrator-blueprint-ai-rehydrate'
import type { BlueprintAiPlanTaskState, OrchestratorStore } from './orchestrator-types'

export {
  detachAllBlueprintPlanStreams,
  isBlueprintPlanRunningStatus,
  markBlueprintPlanConsumed,
  projectSelectedBlueprintPlan,
  resetBlueprintAiStreamsForTests
}

type BlueprintAiActionDeps = {
  get: StoreApi<OrchestratorStore>['getState']
  set: StoreApi<OrchestratorStore>['setState']
  makeNotice: MakeNoticeFn
  persistDefinitionQueued: (
    blueprintId: string,
    buildNext: (current: WorkflowBlueprint) => {
      definition: WorkflowBlueprintDefinition
      onSuccess?: () => void
    } | null,
    opts?: { successNotice?: string }
  ) => Promise<boolean>
}

export function createBlueprintAiActions({
  get,
  set,
  makeNotice,
  persistDefinitionQueued
}: BlueprintAiActionDeps): Pick<
  OrchestratorStore,
  | 'draftBlueprintWithAi'
  | 'previewAdjustBlueprintWithAi'
  | 'applyBlueprintAiPreview'
  | 'clearBlueprintAiPreview'
  | 'clearBlueprintAiPlanTask'
  | 'cancelBlueprintAiPlan'
  | 'rehydrateBlueprintPlanStatuses'
  | 'detachBlueprintPlanStreams'
> {
  const upsertTaskInStore = (
    blueprintId: string,
    nextTask: BlueprintAiPlanTaskState | null
  ): void => {
    set((state) => {
      const nextMap = { ...state.blueprintPlanTasksById }
      if (nextTask) {
        nextMap[blueprintId] = nextTask
      } else {
        delete nextMap[blueprintId]
      }
      return projectSelectedBlueprintPlan(state.selectedBlueprintId, nextMap)
    })
  }

  const handlePlanTerminalOutcome = async (
    blueprintId: string,
    kind: 'draft' | 'adjust',
    prompt: string,
    outcome: AsyncPlanOutcome
  ): Promise<boolean> => {
    if (!outcome.ok) {
      if (outcome.detached) {
        return false
      }
      if (outcome.cancelled) {
        if (outcome.planId) {
          consumedPlanIds.add(outcome.planId)
        }
        upsertTaskInStore(blueprintId, null)
        return false
      }
      set((state) =>
        buildFailedPlanTaskPatch(state, {
          blueprintId,
          kind,
          prompt,
          planId: outcome.planId ?? createIdempotencyKey('plan_err'),
          code: outcome.code,
          message: outcome.message,
          detail: outcome.detail,
          notice: makeNotice('error', outcome.message, outcome.code)
        })
      )
      return false
    }

    set({
      plannerModelEffective: {
        cliId: outcome.data.plannerCliId,
        model: outcome.data.plannerModel,
        effort: outcome.data.plannerEffort
      }
    })

    if (kind === 'draft') {
      if (outcome.persistedBlueprint) {
        set((state) =>
          applyPersistedDraftState(state, {
            planId: outcome.planId,
            sourceBlueprintId: blueprintId,
            created: outcome.persistedBlueprint!,
            notice: makeNotice(
              'success',
              `已生成工作流「${outcome.persistedBlueprint!.name}」，可继续点击节点微调`
            )
          })
        )
        return true
      }
      upsertTaskInStore(blueprintId, null)
      const latestState = get()
      if (!latestState.draftBlueprint || latestState.selectedBlueprintId !== DRAFT_BLUEPRINT_ID) {
        return false
      }
      const fallbackDef = buildFallbackDraftBlueprintDefinition(latestState, outcome.data, prompt)
      if (!fallbackDef) {
        set({ notice: makeNotice('error', 'AI 未能生成有效阶段，请调整描述后重试。') })
        return false
      }
      const created = await get().createBlueprint(fallbackDef)
      if (created) {
        consumedPlanIds.add(outcome.planId)
        set({
          notice: makeNotice('success', `已生成工作流「${created.name}」，可继续点击节点微调`)
        })
      }
      return Boolean(created)
    }

    upsertTaskInStore(blueprintId, null)
    const targetBp =
      blueprintId === DRAFT_BLUEPRINT_ID
        ? get().draftBlueprint
        : (get().blueprints.find((b) => b.blueprintId === blueprintId) ?? null)
    if (!targetBp) {
      return false
    }
    const preview = buildAdjustPreviewFromPlanResult({
      blueprintId,
      prompt,
      title: outcome.data.title,
      rationale: outcome.data.rationale,
      executionSpace: outcome.data.executionSpace,
      stages: outcome.data.stages,
      targetBp,
      clis: get().clis
    })
    if (!preview) {
      set({ notice: makeNotice('error', 'AI 未能生成有效的调整草案，请重试。') })
      return false
    }
    set({ blueprintAiPreview: preview })
    return true
  }

  const attachPlanStreamForBlueprint = (opts: {
    blueprintId: string
    planId: string
    kind: 'draft' | 'adjust'
    prompt: string
    afterSeq: number
  }): Promise<boolean> => {
    const existingStream = activePlanStreamsByBpId.get(opts.blueprintId)
    if (existingStream) {
      if (existingStream.planId === opts.planId) {
        return Promise.resolve(false)
      }
      existingStream.detach()
      activePlanStreamsByBpId.delete(opts.blueprintId)
    }

    const isStillTracked = (): boolean =>
      get().blueprintPlanTasksById[opts.blueprintId]?.planId === opts.planId

    const stream = attachAsyncWorkflowPlanStream(
      { planId: opts.planId, afterSeq: opts.afterSeq },
      {
        isCancelled: () => !isStillTracked(),
        onStatus: (payload) => {
          if (isStillTracked()) {
            set((state) => applyPlanStatusEventPatch(state, opts.blueprintId, payload))
          }
        },
        onLog: (entry) => {
          if (isStillTracked()) {
            set((state) => applyPlanLogChunkPatch(state, opts.blueprintId, entry))
          }
        }
      }
    )

    activePlanStreamsByBpId.set(opts.blueprintId, {
      planId: opts.planId,
      detach: stream.detach,
      cancelLocal: stream.cancelLocal
    })

    return stream.promise.then((outcome) => {
      if (activePlanStreamsByBpId.get(opts.blueprintId)?.planId === opts.planId) {
        activePlanStreamsByBpId.delete(opts.blueprintId)
      }
      return handlePlanTerminalOutcome(opts.blueprintId, opts.kind, opts.prompt, outcome)
    })
  }

  const startPlannerTask = async (opts: {
    blueprintId: string
    kind: 'draft' | 'adjust'
    prompt: string
    draftMeta?: {
      groupId?: string
      name?: string
      sortOrder?: number
      workspaceBinding?: WorkflowBlueprint['workspaceBinding']
    }
    draftGoal?: string
    currentTrackSummary?: string
    errorPrefix: string
  }): Promise<boolean> => {
    const existingTask = get().blueprintPlanTasksById[opts.blueprintId]
    if (existingTask && isBlueprintPlanRunningStatus(existingTask.status)) {
      set({ notice: makeNotice('warning', '该工作模式正在生成中，请等待完成或先取消当前任务。') })
      return false
    }

    const requestId = createIdempotencyKey(opts.kind === 'draft' ? 'bpplan' : 'bpadj')
    const initialTask = buildInitialBlueprintPlanTask({
      blueprintId: opts.blueprintId,
      planId: requestId,
      kind: opts.kind,
      prompt: opts.prompt
    })
    set((state) => {
      const nextMap = { ...state.blueprintPlanTasksById, [opts.blueprintId]: initialTask }
      return {
        blueprintAiPreview: null,
        ...projectSelectedBlueprintPlan(state.selectedBlueprintId, nextMap)
      }
    })

    try {
      const quotaHints = await readCliQuotaHints()
      if (get().blueprintPlanTasksById[opts.blueprintId]?.planId !== requestId) {
        return false
      }
      const startRes = await workflowRpcClient.generatePlan(
        buildBlueprintPlanGenerateParams(get(), { ...opts, requestId, quotaHints })
      )
      if (!startRes.ok) {
        return await handlePlanTerminalOutcome(opts.blueprintId, opts.kind, opts.prompt, {
          ok: false,
          cancelled: startRes.code === 'RUNTIME_RESTART_INTERRUPTED',
          planId: null,
          code: startRes.code,
          message: startRes.message,
          detail: startRes.detail ?? null
        } as AsyncPlanOutcome)
      }

      const planId = startRes.data.planId
      if (get().blueprintPlanTasksById[opts.blueprintId]?.planId !== requestId) {
        if (planId !== requestId) {
          void workflowRpcClient.cancelPlan({ planId, requestId: planId }).catch(() => {})
        }
        return false
      }
      if (planId !== requestId) {
        set((state) => {
          const cur = state.blueprintPlanTasksById[opts.blueprintId]
          if (!cur || cur.planId !== requestId) {
            return state
          }
          const nextMap = {
            ...state.blueprintPlanTasksById,
            [opts.blueprintId]: { ...cur, planId }
          }
          return projectSelectedBlueprintPlan(state.selectedBlueprintId, nextMap)
        })
      }

      return await attachPlanStreamForBlueprint({
        blueprintId: opts.blueprintId,
        planId,
        kind: opts.kind,
        prompt: opts.prompt,
        afterSeq: 0
      })
    } catch (err) {
      if (get().blueprintPlanTasksById[opts.blueprintId]?.planId === requestId) {
        const errMsg = `${opts.errorPrefix}：${err instanceof Error ? err.message : String(err)}`
        await handlePlanTerminalOutcome(opts.blueprintId, opts.kind, opts.prompt, {
          ok: false,
          cancelled: false,
          planId: requestId,
          code: 'INTERNAL_ERROR',
          message: errMsg,
          detail: err instanceof Error ? (err.stack ?? err.message) : String(err)
        })
      }
      return false
    }
  }

  return {
    detachBlueprintPlanStreams: () => detachAllBlueprintPlanStreams(),

    rehydrateBlueprintPlanStatuses: async (targetBlueprintId) => {
      let statusRes: {
        task: WorkflowPlanTaskSnapshot | null
        tasks: WorkflowPlanTaskSnapshot[]
      } | null = null
      try {
        const raw = await workflowRpcClient.getPlanStatus(
          targetBlueprintId ? { blueprintId: targetBlueprintId } : {}
        )
        if (raw && typeof raw === 'object' && Array.isArray(raw.tasks)) {
          statusRes = raw
        }
      } catch {
        return
      }
      if (!statusRes) {
        return
      }

      const snapshots =
        statusRes.task && !statusRes.tasks.some((item) => item.planId === statusRes.task!.planId)
          ? [...statusRes.tasks, statusRes.task]
          : [...statusRes.tasks]
      let toAttach: WorkflowPlanTaskSnapshot[] = []
      let persistedDrafts: { planId: string; sourceBpId: string; blueprint: WorkflowBlueprint }[] =
        []
      set((state) => {
        const applied = applyRehydratedPlanSnapshots(state, {
          targetBlueprintId,
          task: statusRes.task,
          snapshots
        })
        toAttach = applied.toAttach
        persistedDrafts = applied.persistedDrafts
        return applied.patch
      })
      for (const item of persistedDrafts) {
        set((state) =>
          applyPersistedDraftState(state, {
            planId: item.planId,
            sourceBlueprintId: item.sourceBpId,
            created: item.blueprint,
            forceSelect: !targetBlueprintId
          })
        )
      }
      for (const snap of toAttach) {
        if (snap.blueprintId) {
          void attachPlanStreamForBlueprint({
            blueprintId: snap.blueprintId,
            planId: snap.planId,
            kind: snap.kind,
            prompt: snap.prompt,
            afterSeq: snap.lastSeq
          })
        }
      }
    },

    cancelBlueprintAiPlan: async (blueprintIdOverride) => {
      const state = get()
      const targetBpId =
        blueprintIdOverride ?? state.blueprintAiPlanning?.blueprintId ?? state.selectedBlueprintId
      if (!targetBpId) {
        return
      }
      const task = state.blueprintPlanTasksById[targetBpId] ?? state.blueprintAiPlanTask
      const planId =
        task?.planId ??
        (state.blueprintAiPlanning?.blueprintId === targetBpId
          ? state.blueprintAiPlanning.requestId
          : null)
      if (!planId) {
        return
      }
      consumedPlanIds.add(planId)
      const streamHandle = activePlanStreamsByBpId.get(targetBpId)
      activePlanStreamsByBpId.delete(targetBpId)
      upsertTaskInStore(targetBpId, null)
      try {
        streamHandle?.cancelLocal()
      } catch {
        // Ignore teardown errors
      }
      await workflowRpcClient.cancelPlan({ planId, requestId: planId }).catch(() => {})
    },

    clearBlueprintAiPreview: () => {
      const preview = get().blueprintAiPreview
      if (preview) {
        markBlueprintPlanConsumed(get().blueprintPlanTasksById[preview.blueprintId]?.planId)
      }
      set({ blueprintAiPreview: null })
    },

    clearBlueprintAiPlanTask: () => {
      const selectedId = get().selectedBlueprintId
      if (!selectedId) {
        set({ blueprintAiPlanTask: null })
        return
      }
      markBlueprintPlanConsumed(get().blueprintPlanTasksById[selectedId]?.planId)
      upsertTaskInStore(selectedId, null)
    },

    draftBlueprintWithAi: async (instruction) => {
      const trimmed = instruction.trim()
      if (!trimmed) {
        set({ notice: makeNotice('warning', '请先描述你想搭建的工作流目标。') })
        return false
      }
      const draft = get().draftBlueprint
      return await startPlannerTask({
        blueprintId: DRAFT_BLUEPRINT_ID,
        kind: 'draft',
        prompt: trimmed,
        draftMeta: draft
          ? {
              groupId: draft.groupId || UNGROUPED_BLUEPRINT_GROUP_ID,
              name: draft.name,
              sortOrder: draft.sortOrder,
              ...(draft.workspaceBinding !== undefined
                ? { workspaceBinding: draft.workspaceBinding }
                : {})
            }
          : { groupId: UNGROUPED_BLUEPRINT_GROUP_ID },
        errorPrefix: 'AI 起草流程失败'
      })
    },

    previewAdjustBlueprintWithAi: async (blueprintId, instruction) => {
      const trimmed = instruction.trim()
      if (!trimmed) {
        set({ notice: makeNotice('warning', '请先输入想对当前流程做的调整意见。') })
        return false
      }
      const targetBp =
        blueprintId === DRAFT_BLUEPRINT_ID
          ? get().draftBlueprint
          : (get().blueprints.find((b) => b.blueprintId === blueprintId) ?? null)
      if (!targetBp || targetBp.stages.length === 0) {
        return await get().draftBlueprintWithAi(trimmed)
      }
      return await startPlannerTask({
        blueprintId,
        kind: 'adjust',
        prompt: trimmed,
        draftGoal: targetBp.description.trim() || targetBp.name,
        currentTrackSummary: summarizeBlueprintForPlanner(targetBp),
        errorPrefix: 'AI 调整流程失败'
      })
    },

    applyBlueprintAiPreview: async () => {
      const preview = get().blueprintAiPreview
      if (!preview) {
        return false
      }
      return await persistDefinitionQueued(
        preview.blueprintId,
        (current) => ({
          definition: {
            ...extractBlueprintDefinition(current),
            ...(preview.executionSpace ? { executionSpace: preview.executionSpace } : {}),
            stages: sanitizeBlueprintStages(
              preview.stages,
              new Set(current.inputs.map((i) => i.key))
            )
          },
          onSuccess: () => {
            set((state) => {
              const nextMap = { ...state.blueprintPlanTasksById }
              markBlueprintPlanConsumed(nextMap[preview.blueprintId]?.planId)
              delete nextMap[preview.blueprintId]
              return {
                blueprintAiPreview: null,
                selectedBlueprintNodeId: null,
                blueprintEmptyStagesById: {
                  ...state.blueprintEmptyStagesById,
                  [preview.blueprintId]: []
                },
                ...projectSelectedBlueprintPlan(state.selectedBlueprintId, nextMap)
              }
            })
          }
        }),
        { successNotice: '已将 AI 调整草案应用到画布，可继续人工微调' }
      )
    }
  }
}
