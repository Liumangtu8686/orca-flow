import type { RpcSendParams } from '../../../../../shared/rpc-contract/rpc-send-params'
import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type WorkflowBlueprint,
  type WorkflowBlueprintDefinition,
  type WorkflowDraftPlanResult,
  type WorkflowErrorCode,
  type WorkflowPlanLogStream,
  type WorkflowPlanStatusEventPayload,
  type WorkflowPlanTaskSnapshot,
  type WorkflowPlanTaskStatus
} from '../../../../../shared/workflow/workflow-types'
import {
  convertPlannedStagesToBlueprintStages,
  deriveConciseBlueprintTitle
} from '../utils/blueprint-ai-planner'
import {
  createEmptyDraftBlueprint,
  DEFAULT_BLUEPRINT_INPUTS,
  DRAFT_BLUEPRINT_ID,
  isDefaultDraftBlueprintName,
  pickUniqueBlueprintName
} from '../utils/blueprint-distill'
import { resolveBlueprintWorkspaceBinding } from '../utils/workspace-probe'
import type {
  BlueprintAiPlanLogEntry,
  BlueprintAiPlanTaskState,
  OrchestratorNotice,
  OrchestratorStore
} from './orchestrator-types'

const MAX_UI_LOG_ENTRIES = 200
const MAX_UI_LOG_BYTES = 64 * 1024

export type ActivePlanStreamHandle = {
  planId: string
  detach: () => void
  cancelLocal: () => void
}

export const activePlanStreamsByBpId = new Map<string, ActivePlanStreamHandle>()
export const consumedPlanIds = new Set<string>()
let logSeq = 0

export function nextPlanLogId(): string {
  logSeq += 1
  return `planlog_${logSeq}`
}

export function isBlueprintPlanRunningStatus(
  status: WorkflowPlanTaskStatus | null | undefined
): boolean {
  return status === 'starting' || status === 'generating' || status === 'parsing'
}

export function markBlueprintPlanConsumed(planId: string | null | undefined): void {
  if (planId) {
    consumedPlanIds.add(planId)
  }
}

export function projectSelectedBlueprintPlan(
  selectedBlueprintId: string | null,
  tasksById: Record<string, BlueprintAiPlanTaskState>
): Pick<
  OrchestratorStore,
  'blueprintPlanTasksById' | 'blueprintAiPlanTask' | 'blueprintAiPlanning'
> {
  const selectedTask = selectedBlueprintId ? (tasksById[selectedBlueprintId] ?? null) : null
  const selectedPlanning =
    selectedTask && isBlueprintPlanRunningStatus(selectedTask.status)
      ? {
          blueprintId: selectedTask.blueprintId,
          requestId: selectedTask.planId,
          kind: selectedTask.kind
        }
      : null
  return {
    blueprintPlanTasksById: tasksById,
    blueprintAiPlanTask: selectedTask,
    blueprintAiPlanning: selectedPlanning
  }
}

export function detachAllBlueprintPlanStreams(): void {
  for (const handle of activePlanStreamsByBpId.values()) {
    try {
      handle.detach()
    } catch {
      // Ignore already-closed stream handles
    }
  }
  activePlanStreamsByBpId.clear()
}

export function resetBlueprintAiStreamsForTests(): void {
  detachAllBlueprintPlanStreams()
  consumedPlanIds.clear()
  logSeq = 0
}

export function appendBoundedPlanLog(
  task: BlueprintAiPlanTaskState,
  entry: BlueprintAiPlanLogEntry
): { logs: BlueprintAiPlanLogEntry[]; logBytes: number } {
  const entryBytes = entry.chunk.length * 2
  const logs = [...task.logs, entry]
  let logBytes = task.logBytes + entryBytes
  while (logs.length > MAX_UI_LOG_ENTRIES || logBytes > MAX_UI_LOG_BYTES) {
    const dropped = logs.shift()
    if (!dropped) {
      break
    }
    logBytes -= dropped.chunk.length * 2
  }
  return { logs, logBytes: Math.max(0, logBytes) }
}

export function snapshotToBlueprintPlanTaskState(
  snap: WorkflowPlanTaskSnapshot
): BlueprintAiPlanTaskState {
  const blueprintId = snap.blueprintId ?? DRAFT_BLUEPRINT_ID
  const logs: BlueprintAiPlanLogEntry[] = []
  let logBytes = 0
  for (const item of snap.logs) {
    const entry: BlueprintAiPlanLogEntry = {
      id: nextPlanLogId(),
      stream: item.stream,
      chunk: item.chunk,
      createdAt: item.createdAt
    }
    logs.push(entry)
    logBytes += entry.chunk.length * 2
  }
  const startedAtMs = Date.parse(snap.startedAt)
  const finishedAtMs = snap.finishedAt ? Date.parse(snap.finishedAt) : null
  return {
    blueprintId,
    planId: snap.planId,
    kind: snap.kind,
    prompt: snap.prompt,
    status: snap.status,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now(),
    finishedAtMs: finishedAtMs !== null && Number.isFinite(finishedAtMs) ? finishedAtMs : null,
    logs,
    logBytes,
    errorCode: snap.errorCode ?? null,
    errorMessage: snap.errorMessage ?? null,
    errorDetail: snap.detail ?? null
  }
}

export function applyPersistedDraftState(
  state: OrchestratorStore,
  args: {
    planId: string
    sourceBlueprintId: string
    created: WorkflowBlueprint
    forceSelect?: boolean
    notice?: OrchestratorNotice
  }
): Partial<OrchestratorStore> {
  const { planId, sourceBlueprintId, created, forceSelect = false, notice } = args
  consumedPlanIds.add(planId)
  const nextMap = { ...state.blueprintPlanTasksById }
  delete nextMap[sourceBlueprintId]
  delete nextMap[created.blueprintId]
  const exists = state.blueprints.some((b) => b.blueprintId === created.blueprintId)
  const nextBlueprints = exists
    ? state.blueprints.map((b) =>
        b.blueprintId === created.blueprintId && created.revision >= b.revision ? created : b
      )
    : [...state.blueprints, created]
  const shouldSelectCreated =
    forceSelect ||
    state.selectedBlueprintId === sourceBlueprintId ||
    state.selectedBlueprintId === DRAFT_BLUEPRINT_ID ||
    !state.selectedBlueprintId
  const nextSelectedId = shouldSelectCreated ? created.blueprintId : state.selectedBlueprintId
  const dropDraft =
    sourceBlueprintId === DRAFT_BLUEPRINT_ID &&
    Boolean(state.draftBlueprint && state.draftBlueprint.stages.length === 0)
  return {
    draftBlueprint: dropDraft ? null : state.draftBlueprint,
    blueprints: nextBlueprints,
    selectedBlueprintId: nextSelectedId,
    selectedBlueprintNodeId: shouldSelectCreated ? null : state.selectedBlueprintNodeId,
    blueprintRunHistoryOpen: shouldSelectCreated ? false : state.blueprintRunHistoryOpen,
    blueprintAiPreview: null,
    blueprintAutoSaveStatus: 'saved',
    activeBlueprintRunIdByBlueprintId: {
      ...state.activeBlueprintRunIdByBlueprintId,
      [created.blueprintId]: state.activeBlueprintRunIdByBlueprintId[created.blueprintId] ?? null
    },
    ...projectSelectedBlueprintPlan(nextSelectedId, nextMap),
    ...(notice ? { notice } : {})
  }
}

export function applyRehydratedPlanSnapshots(
  state: OrchestratorStore,
  args: {
    targetBlueprintId?: string
    task: WorkflowPlanTaskSnapshot | null
    snapshots: readonly WorkflowPlanTaskSnapshot[]
  }
): {
  patch: Partial<OrchestratorStore>
  toAttach: WorkflowPlanTaskSnapshot[]
  persistedDrafts: { planId: string; sourceBpId: string; blueprint: WorkflowBlueprint }[]
} {
  const { targetBlueprintId, task, snapshots } = args
  const toAttach: WorkflowPlanTaskSnapshot[] = []
  const persistedDrafts: { planId: string; sourceBpId: string; blueprint: WorkflowBlueprint }[] = []

  const nextMap = { ...state.blueprintPlanTasksById }
  let nextDraft = state.draftBlueprint
  let nextPreview = state.blueprintAiPreview

  if (
    targetBlueprintId &&
    !task &&
    isBlueprintPlanRunningStatus(nextMap[targetBlueprintId]?.status)
  ) {
    delete nextMap[targetBlueprintId]
  }

  for (const snap of snapshots) {
    const bpId = snap.blueprintId
    if (!bpId) {
      continue
    }
    if (isBlueprintPlanRunningStatus(snap.status)) {
      const existing = nextMap[bpId]
      if (!existing || existing.planId !== snap.planId || !activePlanStreamsByBpId.has(bpId)) {
        nextMap[bpId] = snapshotToBlueprintPlanTaskState(snap)
        toAttach.push(snap)
      }
      if (bpId === DRAFT_BLUEPRINT_ID && !nextDraft) {
        nextDraft = createEmptyDraftBlueprint(
          UNGROUPED_BLUEPRINT_GROUP_ID,
          state.blueprints.map((b) => b.name)
        )
      }
    } else if (snap.status === 'failed') {
      if (!consumedPlanIds.has(snap.planId)) {
        nextMap[bpId] = snapshotToBlueprintPlanTaskState(snap)
        if (bpId === DRAFT_BLUEPRINT_ID && !nextDraft) {
          nextDraft = createEmptyDraftBlueprint(
            UNGROUPED_BLUEPRINT_GROUP_ID,
            state.blueprints.map((b) => b.name)
          )
        }
      }
    } else if (snap.status === 'succeeded') {
      if (!consumedPlanIds.has(snap.planId)) {
        if (snap.kind === 'draft' && snap.persistedBlueprint) {
          persistedDrafts.push({
            planId: snap.planId,
            sourceBpId: bpId,
            blueprint: snap.persistedBlueprint
          })
        } else if (
          snap.kind === 'adjust' &&
          snap.result &&
          bpId === state.selectedBlueprintId &&
          !nextPreview
        ) {
          const targetBp = state.blueprints.find((b) => b.blueprintId === bpId)
          if (targetBp) {
            nextPreview = buildAdjustPreviewFromPlanResult({
              blueprintId: bpId,
              prompt: snap.prompt,
              title: snap.result.title,
              rationale: snap.result.rationale,
              executionSpace: snap.result.executionSpace,
              stages: snap.result.stages,
              targetBp,
              clis: state.clis
            })
          }
        }
      }
      if (nextMap[bpId]?.planId === snap.planId) {
        delete nextMap[bpId]
      }
    } else if (snap.status === 'cancelled' && nextMap[bpId]?.planId === snap.planId) {
      delete nextMap[bpId]
    }
  }

  const nextSelectedId =
    !state.selectedBlueprintId && nextDraft ? DRAFT_BLUEPRINT_ID : state.selectedBlueprintId

  return {
    patch: {
      draftBlueprint: nextDraft,
      selectedBlueprintId: nextSelectedId,
      blueprintAiPreview: nextPreview,
      ...projectSelectedBlueprintPlan(nextSelectedId, nextMap)
    },
    toAttach,
    persistedDrafts
  }
}

export type MakeNoticeFn = (
  tone: OrchestratorNotice['tone'],
  text: string,
  code?: WorkflowErrorCode
) => OrchestratorNotice

export function buildFailedPlanTaskPatch(
  state: OrchestratorStore,
  args: {
    blueprintId: string
    kind: 'draft' | 'adjust'
    prompt: string
    planId: string
    code: WorkflowErrorCode
    message: string
    detail: string | null
    notice: OrchestratorNotice
  }
): Partial<OrchestratorStore> {
  const cur = state.blueprintPlanTasksById[args.blueprintId]
  const failedTask: BlueprintAiPlanTaskState = cur
    ? {
        ...cur,
        status: 'failed',
        finishedAtMs: Date.now(),
        errorCode: args.code,
        errorMessage: args.message,
        errorDetail: args.detail
      }
    : {
        blueprintId: args.blueprintId,
        planId: args.planId,
        kind: args.kind,
        prompt: args.prompt,
        status: 'failed',
        startedAtMs: Date.now(),
        finishedAtMs: Date.now(),
        logs: [],
        logBytes: 0,
        errorCode: args.code,
        errorMessage: args.message,
        errorDetail: args.detail
      }
  const nextMap = { ...state.blueprintPlanTasksById, [args.blueprintId]: failedTask }
  return {
    ...projectSelectedBlueprintPlan(state.selectedBlueprintId, nextMap),
    notice: args.notice
  }
}

export function buildAdjustPreviewFromPlanResult(args: {
  blueprintId: string
  prompt: string
  title: string
  rationale: string
  executionSpace?: WorkflowDraftPlanResult['executionSpace']
  stages: Parameters<typeof convertPlannedStagesToBlueprintStages>[0]
  targetBp: WorkflowBlueprint
  clis: OrchestratorStore['clis']
}): OrchestratorStore['blueprintAiPreview'] {
  const stages = convertPlannedStagesToBlueprintStages(
    args.stages,
    new Set(args.targetBp.inputs.map((i) => i.key)),
    args.clis
  )
  if (stages.length === 0) {
    return null
  }
  return {
    blueprintId: args.blueprintId,
    instruction: args.prompt,
    title: deriveConciseBlueprintTitle(args.title, args.targetBp.name),
    rationale: args.rationale || '已按意见生成流程调整草案',
    ...(args.executionSpace ? { executionSpace: args.executionSpace } : {}),
    stages
  }
}

export function buildInitialBlueprintPlanTask(args: {
  blueprintId: string
  planId: string
  kind: 'draft' | 'adjust'
  prompt: string
}): BlueprintAiPlanTaskState {
  return {
    blueprintId: args.blueprintId,
    planId: args.planId,
    kind: args.kind,
    prompt: args.prompt,
    status: 'starting',
    startedAtMs: Date.now(),
    finishedAtMs: null,
    logs: [],
    logBytes: 0,
    errorCode: null,
    errorMessage: null,
    errorDetail: null
  }
}

export function buildBlueprintPlanGenerateParams(
  snap: OrchestratorStore,
  opts: {
    requestId: string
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
    quotaHints: Record<string, string>
  }
): RpcSendParams<'workflow.plan.generate'> {
  const plannerTarget = snap.plannerModelEffective ?? snap.plannerModelPref
  const targetBp =
    opts.blueprintId === DRAFT_BLUEPRINT_ID
      ? snap.draftBlueprint
      : (snap.blueprints.find((b) => b.blueprintId === opts.blueprintId) ?? null)
  const binding = resolveBlueprintWorkspaceBinding(targetBp)
  return {
    requestId: opts.requestId,
    blueprintId: opts.blueprintId,
    planKind: opts.kind,
    ...(opts.draftMeta ? { draftMeta: opts.draftMeta } : {}),
    prompt: opts.prompt,
    workspacePolicy: binding.workspacePolicy,
    repoPath: binding.repoPath || null,
    ...(opts.draftGoal ? { draftGoal: opts.draftGoal } : {}),
    ...(opts.currentTrackSummary ? { currentTrackSummary: opts.currentTrackSummary } : {}),
    ...(plannerTarget
      ? {
          preferredCliId: plannerTarget.cliId,
          preferredModel: plannerTarget.model,
          preferredEffort: plannerTarget.effort
        }
      : {}),
    ...(Object.keys(opts.quotaHints).length > 0 ? { quotaHints: opts.quotaHints } : {})
  }
}

export function buildFallbackDraftBlueprintDefinition(
  latestState: OrchestratorStore,
  data: WorkflowDraftPlanResult,
  prompt: string
): WorkflowBlueprintDefinition | null {
  if (!latestState.draftBlueprint || latestState.selectedBlueprintId !== DRAFT_BLUEPRINT_ID) {
    return null
  }
  const draft = latestState.draftBlueprint
  const inputs = draft.inputs.length > 0 ? draft.inputs : DEFAULT_BLUEPRINT_INPUTS
  const stages = convertPlannedStagesToBlueprintStages(
    data.stages,
    new Set(inputs.map((i) => i.key)),
    latestState.clis
  )
  if (stages.length === 0) {
    return null
  }
  const rawTitle = isDefaultDraftBlueprintName(draft.name)
    ? deriveConciseBlueprintTitle(data.title, prompt)
    : draft.name.trim()
  return {
    groupId: draft.groupId || UNGROUPED_BLUEPRINT_GROUP_ID,
    name: pickUniqueBlueprintName(
      rawTitle,
      latestState.blueprints.map((b) => b.name)
    ),
    description: data.rationale || prompt.slice(0, 200),
    ...(data.executionSpace ? { executionSpace: data.executionSpace } : {}),
    ...(draft.workspaceBinding !== undefined ? { workspaceBinding: draft.workspaceBinding } : {}),
    sortOrder: draft.sortOrder,
    inputs,
    stages
  }
}

export function applyPlanStatusEventPatch(
  state: OrchestratorStore,
  blueprintId: string,
  payload: WorkflowPlanStatusEventPayload
): Partial<OrchestratorStore> {
  const cur = state.blueprintPlanTasksById[blueprintId]
  const nextEffective = payload.plannerCliId
    ? {
        cliId: payload.plannerCliId,
        model: payload.plannerModel ?? null,
        effort: payload.plannerEffort ?? null
      }
    : state.plannerModelEffective
  if (!cur) {
    return { plannerModelEffective: nextEffective }
  }
  const nextMap = {
    ...state.blueprintPlanTasksById,
    [blueprintId]: { ...cur, planId: payload.planId, status: payload.status }
  }
  return {
    plannerModelEffective: nextEffective,
    ...projectSelectedBlueprintPlan(state.selectedBlueprintId, nextMap)
  }
}

export function applyPlanLogChunkPatch(
  state: OrchestratorStore,
  blueprintId: string,
  entry: { stream: WorkflowPlanLogStream; chunk: string; createdAt: string }
): Partial<OrchestratorStore> | OrchestratorStore {
  const cur = state.blueprintPlanTasksById[blueprintId]
  if (!cur) {
    return state
  }
  const logItem: BlueprintAiPlanLogEntry = {
    id: nextPlanLogId(),
    stream: entry.stream,
    chunk: entry.chunk,
    createdAt: entry.createdAt
  }
  const next = appendBoundedPlanLog(cur, logItem)
  const nextMap = {
    ...state.blueprintPlanTasksById,
    [blueprintId]: { ...cur, logs: next.logs, logBytes: next.logBytes }
  }
  return projectSelectedBlueprintPlan(state.selectedBlueprintId, nextMap)
}
