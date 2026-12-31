import type { StoreApi } from 'zustand'
import type { WorkflowErrorCode, WorkflowMode } from '../../../../../shared/workflow/workflow-types'
import { createIdempotencyKey, workflowRpcClient } from '../rpc/workflow-rpc-client'
import {
  areDraftNodesReady,
  buildDagCreateParams,
  buildDraftFromSnapshot,
  resolveEmptyDispatchFallback
} from './orchestrator-draft-helpers'
import {
  omitBlueprintRunIds,
  restoreBlueprintRunIds,
  sessionRunIds
} from './orchestrator-blueprint-run-lists'
import { holdRunDelete, releaseRunDelete } from './orchestrator-optimistic-deletes'
import { unsubscribeRunStream } from './orchestrator-subscriptions'
import type {
  DraftAttachment,
  OrchestratorNotice,
  OrchestratorStore,
  PaneId
} from './orchestrator-types'

type RunActionDeps = {
  get: StoreApi<OrchestratorStore>['getState']
  set: StoreApi<OrchestratorStore>['setState']
  withActionGuard: (key: string, fn: () => Promise<boolean>) => Promise<boolean>
  makeNotice: (
    tone: OrchestratorNotice['tone'],
    text: string,
    code?: WorkflowErrorCode
  ) => OrchestratorNotice
  getPaneEpoch: (paneId: PaneId) => number
  syncStreams: () => void
  withInitialAttachmentRefs: (text: string, attachments: DraftAttachment[]) => string
}

function pickOwned<T>(record: Record<string, T>, ids: ReadonlySet<string>): Record<string, T> {
  const next: Record<string, T> = {}
  for (const id of ids) {
    if (Object.hasOwn(record, id)) {
      next[id] = record[id]!
    }
  }
  return next
}

function detailsForRuns(
  state: Pick<OrchestratorStore, 'nodeDetailsByKey'>,
  ids: ReadonlySet<string>
): OrchestratorStore['nodeDetailsByKey'] {
  const next: OrchestratorStore['nodeDetailsByKey'] = {}
  for (const [key, value] of Object.entries(state.nodeDetailsByKey)) {
    if (ids.has(key.split('::')[0] ?? '')) {
      next[key] = value
    }
  }
  return next
}

function stripRunIds(
  state: OrchestratorStore,
  ids: ReadonlySet<string>
): Partial<OrchestratorStore> {
  const snapshotsByRunId = { ...state.snapshotsByRunId }
  const boardByRunId = { ...state.boardByRunId }
  const trackExpandedByRunId = { ...state.trackExpandedByRunId }
  for (const id of ids) {
    delete snapshotsByRunId[id]
    delete boardByRunId[id]
    delete trackExpandedByRunId[id]
  }
  const nodeDetailsByKey: OrchestratorStore['nodeDetailsByKey'] = {}
  for (const [key, value] of Object.entries(state.nodeDetailsByKey)) {
    if (!ids.has(key.split('::')[0] ?? '')) {
      nodeDetailsByKey[key] = value
    }
  }
  const removedCount = state.runs.reduce((count, run) => count + (ids.has(run.runId) ? 1 : 0), 0)
  return {
    runs: state.runs.filter((run) => !ids.has(run.runId)),
    runsTotal: Math.max(0, state.runsTotal - removedCount),
    snapshotsByRunId,
    boardByRunId,
    trackExpandedByRunId,
    nodeDetailsByKey,
    boardDrawerRunId:
      state.boardDrawerRunId && ids.has(state.boardDrawerRunId) ? null : state.boardDrawerRunId,
    inspectorTarget:
      state.inspectorTarget && ids.has(state.inspectorTarget.runId) ? null : state.inspectorTarget,
    applyModalTarget:
      state.applyModalTarget && ids.has(state.applyModalTarget.runId)
        ? null
        : state.applyModalTarget,
    ...omitBlueprintRunIds(state, ids)
  }
}

function mergeRemovedRuns(
  current: OrchestratorStore['runs'],
  removed: OrchestratorStore['runs']
): OrchestratorStore['runs'] {
  const seen = new Set(current.map((run) => run.runId))
  const next = current.slice()
  for (const run of removed) {
    if (!seen.has(run.runId)) {
      next.push(run)
    }
  }
  return next
}

function restoreClosedPane(
  current: OrchestratorStore['panes']['primary'],
  previous: OrchestratorStore['panes']['primary'],
  ids: ReadonlySet<string>
): OrchestratorStore['panes']['primary'] {
  if (!previous.runId || !ids.has(previous.runId) || current.runId !== null) {
    return current
  }
  return previous
}

export function createRunActions({
  get,
  set,
  withActionGuard,
  makeNotice,
  getPaneEpoch,
  syncStreams,
  withInitialAttachmentRefs
}: RunActionDeps): Pick<
  OrchestratorStore,
  'launchDagWorkflow' | 'launchNextDagRound' | 'cancelRun' | 'deleteRunThread'
> {
  const commitAndStartDagRun = async (
    paneId: PaneId,
    capturedEpoch: number,
    trimmedDispatch: string,
    createParams: ReturnType<typeof buildDagCreateParams>,
    collapsePrevRunId?: string
  ): Promise<boolean> => {
    const created = await workflowRpcClient.createRun(createParams)
    if (!created.ok) {
      set({ notice: makeNotice('error', created.message, created.code) })
      return false
    }
    const { snapshot } = created.data
    set((state) => ({
      trackExpandedByRunId: {
        ...state.trackExpandedByRunId,
        ...(collapsePrevRunId ? { [collapsePrevRunId]: false } : {}),
        [snapshot.run.runId]: false
      },
      panes:
        getPaneEpoch(paneId) === capturedEpoch
          ? {
              ...state.panes,
              [paneId]: {
                ...state.panes[paneId],
                runId: snapshot.run.runId,
                draftSyncedFromRunId: snapshot.run.runId,
                draft: buildDraftFromSnapshot(snapshot)
              }
            }
          : state.panes,
      snapshotsByRunId: {
        ...state.snapshotsByRunId,
        [snapshot.run.runId]: {
          snapshot,
          lastSeq: snapshot.latestSeq,
          liveLogsByNode: {},
          activities: [
            {
              id: `launch_${snapshot.run.runId}`,
              runId: snapshot.run.runId,
              nodeId: null,
              kind: 'lifecycle',
              title:
                snapshot.run.roundIndex > 1
                  ? `启动第 ${snapshot.run.roundIndex} 轮编排`
                  : '启动多模型编排',
              detail: trimmedDispatch,
              createdAt: snapshot.run.createdAt
            }
          ]
        }
      }
    }))
    syncStreams()
    const started = await workflowRpcClient.startRun({
      runId: snapshot.run.runId,
      idempotencyKey: createIdempotencyKey('start')
    })
    if (!started.ok) {
      set({ notice: makeNotice('error', started.message, started.code) })
      return false
    }
    void get().refreshRuns()
    void get().loadRunBoard(snapshot.run.runId)
    return true
  }

  return {
    launchDagWorkflow: async (paneId, dispatchMessage, attachments = []) => {
      const trimmed = dispatchMessage.trim()
      const paneCheck = get().panes[paneId]
      const canLaunchEmpty =
        Boolean(paneCheck.draft.draftGoal.trim()) || areDraftNodesReady(paneCheck.draft.stages)
      if (!trimmed && !canLaunchEmpty) {
        return false
      }
      return await withActionGuard(`launch_dag:${paneId}`, async () => {
        const pane = get().panes[paneId]
        const capturedEpoch = getPaneEpoch(paneId)
        if (pane.draft.stages.every((s) => s.nodes.length === 0)) {
          set({ notice: makeNotice('warning', '请先添加至少 1 个编排节点。') })
          return false
        }
        const { effectiveDispatch, fallbackTitle } = resolveEmptyDispatchFallback(
          pane.draft,
          trimmed
        )
        const dispatchWithAttachments = effectiveDispatch
          ? withInitialAttachmentRefs(effectiveDispatch, attachments)
          : withInitialAttachmentRefs('', attachments)
        return await commitAndStartDagRun(
          paneId,
          capturedEpoch,
          effectiveDispatch || fallbackTitle,
          buildDagCreateParams(pane.draft, dispatchWithAttachments)
        )
      })
    },

    launchNextDagRound: async (paneId, currentRunId, dispatchMessage, attachments = []) => {
      const trimmed = dispatchMessage.trim()
      return await withActionGuard(`launch_dag:${paneId}`, async () => {
        const pane = get().panes[paneId]
        const capturedEpoch = getPaneEpoch(paneId)
        const prevSnap = get().snapshotsByRunId[currentRunId]?.snapshot
        if (!prevSnap) {
          return false
        }
        const baseDraft =
          pane.draftSyncedFromRunId === currentRunId ? pane.draft : buildDraftFromSnapshot(prevSnap)
        const canLaunchEmpty =
          Boolean(baseDraft.draftGoal.trim()) || areDraftNodesReady(baseDraft.stages)
        if (!trimmed && !canLaunchEmpty) {
          return false
        }
        if (baseDraft.stages.every((s) => s.nodes.length === 0)) {
          set({ notice: makeNotice('warning', '请先添加至少 1 个编排节点。') })
          return false
        }
        const { effectiveDispatch, fallbackTitle } = resolveEmptyDispatchFallback(
          baseDraft,
          trimmed
        )
        const dispatchWithAttachments = effectiveDispatch
          ? withInitialAttachmentRefs(effectiveDispatch, attachments)
          : withInitialAttachmentRefs('', attachments)
        return await commitAndStartDagRun(
          paneId,
          capturedEpoch,
          effectiveDispatch || fallbackTitle,
          buildDagCreateParams(baseDraft, dispatchWithAttachments, {
            threadId: prevSnap.run.threadId || prevSnap.run.runId,
            roundIndex: (prevSnap.run.roundIndex || 1) + 1,
            title: prevSnap.run.title
          }),
          currentRunId
        )
      })
    },

    cancelRun: async (runId) =>
      await withActionGuard(`cancel:${runId}`, async () => {
        const res = await workflowRpcClient.cancelRun({
          runId,
          idempotencyKey: createIdempotencyKey('cancel'),
          reason: 'user_cancelled'
        })
        if (!res.ok) {
          set({ notice: makeNotice('error', res.message, res.code) })
          return false
        }
        const before = get()
        const affectedBlueprintIds = new Set<string>()
        const snapBpId = before.snapshotsByRunId[runId]?.snapshot.blueprintState?.blueprintId
        if (snapBpId) {
          affectedBlueprintIds.add(snapBpId)
        }
        for (const [bpId, items] of Object.entries(before.blueprintRunsByBlueprintId)) {
          if (items.some((item) => item.runId === runId)) {
            affectedBlueprintIds.add(bpId)
          }
        }
        for (const [bpId, activeId] of Object.entries(before.activeBlueprintRunIdByBlueprintId)) {
          if (activeId === runId) {
            affectedBlueprintIds.add(bpId)
          }
        }
        unsubscribeRunStream(runId)
        set((state) => {
          const nextRuns = state.runs.map((item) =>
            item.runId === runId
              ? {
                  ...item,
                  state: 'Cancelled' as const,
                  waitingApprovalCount: 0,
                  waitingGateCount: 0,
                  waitingUserReply: false
                }
              : item
          )
          const nextBpRuns: typeof state.blueprintRunsByBlueprintId = {
            ...state.blueprintRunsByBlueprintId
          }
          for (const bpId of affectedBlueprintIds) {
            const list = nextBpRuns[bpId]
            if (list) {
              nextBpRuns[bpId] = list.map((item) =>
                item.runId === runId
                  ? {
                      ...item,
                      state: 'Cancelled' as const,
                      waitingApprovalCount: 0,
                      waitingGateCount: 0,
                      waitingUserReply: false
                    }
                  : item
              )
            }
          }
          return { runs: nextRuns, blueprintRunsByBlueprintId: nextBpRuns }
        })
        await get().loadRunSnapshot(runId, { forceAuthoritative: true })
        await Promise.all(
          Array.from(affectedBlueprintIds).map((bpId) => get().loadBlueprintRuns(bpId))
        )
        void get().refreshRuns()
        return true
      }),

    deleteRunThread: async (runId, includeThread = true) =>
      await withActionGuard(`delete_run:${runId}`, async () => {
        const before = get()
        const removedIds = sessionRunIds(before, runId, includeThread)
        const removedRuns = before.runs.filter((run) => removedIds.has(run.runId)).slice()
        for (const id of removedIds) {
          holdRunDelete(id)
        }
        const affectedPanes: { paneId: PaneId; mode: WorkflowMode }[] = []
        for (const pid of ['primary', 'secondary'] as const) {
          const paneRunId = before.panes[pid].runId
          if (paneRunId && removedIds.has(paneRunId)) {
            const snapMode = before.snapshotsByRunId[paneRunId]?.snapshot.run.mode
            affectedPanes.push({
              paneId: pid,
              mode: snapMode ?? before.panes[pid].draft.mode
            })
          }
        }
        const panesBefore = {
          primary: before.panes.primary,
          secondary: before.panes.secondary
        }
        set((state) => stripRunIds(state, removedIds))
        for (const affected of affectedPanes) {
          get().startNewDraftInPane(affected.paneId, affected.mode)
        }
        syncStreams()

        const restore = (message: string, code?: WorkflowErrorCode): void => {
          for (const id of removedIds) {
            releaseRunDelete(id)
          }
          set((state) => {
            const runs = mergeRemovedRuns(state.runs, removedRuns)
            return {
              runs,
              runsTotal: state.runsTotal + (runs.length - state.runs.length),
              snapshotsByRunId: {
                ...state.snapshotsByRunId,
                ...pickOwned(before.snapshotsByRunId, removedIds)
              },
              boardByRunId: {
                ...state.boardByRunId,
                ...pickOwned(before.boardByRunId, removedIds)
              },
              trackExpandedByRunId: {
                ...state.trackExpandedByRunId,
                ...pickOwned(before.trackExpandedByRunId, removedIds)
              },
              nodeDetailsByKey: {
                ...state.nodeDetailsByKey,
                ...detailsForRuns(before, removedIds)
              },
              panes: {
                primary: restoreClosedPane(state.panes.primary, panesBefore.primary, removedIds),
                secondary: restoreClosedPane(
                  state.panes.secondary,
                  panesBefore.secondary,
                  removedIds
                )
              },
              ...restoreBlueprintRunIds(state, before, removedIds),
              notice: makeNotice('error', message, code)
            }
          })
        }

        let res: Awaited<ReturnType<typeof workflowRpcClient.deleteRun>>
        try {
          res = await workflowRpcClient.deleteRun({ runId, includeThread })
        } catch (err) {
          restore(err instanceof Error ? err.message : '删除会话失败')
          return false
        }
        if (!res.ok) {
          restore(res.message, res.code)
          return false
        }
        const extraIds = res.data.deletedRunIds.filter((id) => !removedIds.has(id))
        for (const id of extraIds) {
          holdRunDelete(id)
        }
        if (extraIds.length > 0) {
          set((state) => stripRunIds(state, new Set(extraIds)))
        }
        return true
      })
  }
}
