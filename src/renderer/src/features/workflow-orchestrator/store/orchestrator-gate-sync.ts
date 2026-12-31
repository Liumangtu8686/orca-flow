import type { StoreApi } from 'zustand'
import type {
  BlueprintNode,
  WorkflowBlueprint,
  WorkflowErrorCode,
  WorkflowRunSnapshot
} from '../../../../../shared/workflow/workflow-types'
import { createIdempotencyKey, workflowRpcClient } from '../rpc/workflow-rpc-client'
import { invalidateBlueprintRuns } from './orchestrator-blueprint-run-generation'
import type {
  OrchestratorNotice,
  OrchestratorStore,
  RecoverBlueprintNodeArgs
} from './orchestrator-types'
import { DRAFT_BLUEPRINT_ID } from '../utils/blueprint-distill'

export const GATE_NOT_PERSISTED_MESSAGE = '放行没有写入，这条历史已失效，请直接删除该记录。'

export function approvePersisted(
  snapshot: { nodes: { nodeId: string; status: string }[] } | null,
  nodeId: string
): boolean {
  const node = snapshot?.nodes.find((item) => item.nodeId === nodeId)
  return node?.status === 'Done'
}

export function patchBlueprintRunFromSnapshot(
  state: Pick<OrchestratorStore, 'blueprintRunsByBlueprintId'>,
  runId: string,
  snapshot: WorkflowRunSnapshot
): Partial<OrchestratorStore> | null {
  let changed = false
  const blueprintRunsByBlueprintId = { ...state.blueprintRunsByBlueprintId }
  const waiting = snapshot.nodes.filter((node) => node.status === 'WaitingApproval').length
  const running = snapshot.nodes.filter((node) => node.status === 'Running').length
  for (const [blueprintId, runs] of Object.entries(blueprintRunsByBlueprintId)) {
    const index = runs.findIndex((run) => run.runId === runId)
    if (index === -1) {
      continue
    }
    const next = runs.slice()
    next[index] = {
      ...runs[index]!,
      state: snapshot.run.state,
      waitingGateCount: waiting,
      waitingApprovalCount: waiting,
      runningNodeCount: running,
      waitingUserReply: snapshot.run.state === 'WaitingUserReply'
    }
    blueprintRunsByBlueprintId[blueprintId] = next
    changed = true
  }
  return changed ? { blueprintRunsByBlueprintId } : null
}

type GateDeps = {
  get: StoreApi<OrchestratorStore>['getState']
  set: StoreApi<OrchestratorStore>['setState']
  makeNotice: (
    tone: OrchestratorNotice['tone'],
    text: string,
    code?: WorkflowErrorCode
  ) => OrchestratorNotice
}

export async function applyGateDecision(
  deps: GateDeps,
  runId: string,
  nodeId: string,
  decision: 'approve' | 'reject',
  comment?: string,
  targetNodeId?: string
): Promise<boolean> {
  const { get, set, makeNotice } = deps
  for (const [blueprintId, runs] of Object.entries(get().blueprintRunsByBlueprintId)) {
    if (runs.some((run) => run.runId === runId)) {
      invalidateBlueprintRuns(blueprintId)
    }
  }
  const runtime = get().snapshotsByRunId[runId]?.snapshot.nodes.find(
    (node) => node.nodeId === nodeId
  )
  let failed: { message: string; code: WorkflowErrorCode } | null = null
  try {
    const res = await workflowRpcClient.decideGate({
      runId,
      nodeId,
      decision,
      comment: comment?.trim() || undefined,
      ...(decision === 'reject' && targetNodeId?.trim()
        ? { targetNodeId: targetNodeId.trim() }
        : {}),
      idempotencyKey: createIdempotencyKey('gate'),
      expectedRevision: runtime?.revision,
      expectedAttemptSeq: runtime?.attemptSeq
    })
    if (!res.ok) {
      failed = { message: res.message, code: res.code }
    }
  } catch (err) {
    failed = {
      message: err instanceof Error ? err.message : '放行失败',
      code: 'INTERNAL_ERROR'
    }
  }
  const snapshot = await get().loadRunSnapshot(runId, { forceAuthoritative: true })
  if (snapshot) {
    const patch = patchBlueprintRunFromSnapshot(get(), runId, snapshot)
    if (patch) {
      set(patch)
    }
  }
  if (decision === 'approve' && !approvePersisted(snapshot, nodeId)) {
    set({
      notice: makeNotice(
        'error',
        failed?.message || GATE_NOT_PERSISTED_MESSAGE,
        failed?.code ?? 'INVALID_STATE_TRANSITION'
      )
    })
    return false
  }
  if (decision !== 'approve' && failed) {
    set({ notice: makeNotice('error', failed.message, failed.code) })
    return false
  }
  set({
    notice: makeNotice(
      decision === 'approve' ? 'success' : 'warning',
      decision === 'approve' ? '已放行推进下一阶段' : '已附意见驳回，流程已退回上游重做'
    )
  })
  void get().loadNodeDetail(runId, nodeId)
  const blueprintId = get().selectedBlueprintId
  if (blueprintId && blueprintId !== DRAFT_BLUEPRINT_ID) {
    void get().loadBlueprintRuns(blueprintId)
  }
  return true
}

export async function executeRecoverBlueprintNode(
  deps: GateDeps,
  args: RecoverBlueprintNodeArgs
): Promise<boolean> {
  const { get, set, makeNotice } = deps
  const runtime = get().snapshotsByRunId[args.runId]?.snapshot.nodes.find(
    (n) => n.nodeId === args.nodeId
  )
  const res = await workflowRpcClient.recoverBlueprintNode({
    runId: args.runId,
    nodeId: args.nodeId,
    action: args.action,
    ...(args.targetNodeId ? { targetNodeId: args.targetNodeId } : {}),
    ...(args.promptOverride !== undefined ? { promptOverride: args.promptOverride } : {}),
    ...(args.syncToBlueprint ? { syncToBlueprint: true } : {}),
    ...(args.comment ? { comment: args.comment } : {}),
    ...(args.clearSession ? { clearSession: true } : {}),
    idempotencyKey: createIdempotencyKey('recover'),
    expectedRevision: runtime?.revision,
    expectedAttemptSeq: runtime?.attemptSeq
  })
  if (!res.ok) {
    set({ notice: makeNotice('error', res.message, res.code) })
    return false
  }
  await get().loadRunSnapshot(args.runId, { forceAuthoritative: true })
  void get().loadNodeDetail(args.runId, args.nodeId)
  if (res.data.blueprintUpdated) {
    void get().refreshBlueprintCatalog()
  }
  const bpId = get().selectedBlueprintId
  if (bpId && bpId !== DRAFT_BLUEPRINT_ID) {
    void get().loadBlueprintRuns(bpId)
  }
  const label =
    args.action === 'skip_node'
      ? '已跳过当前节点并继续后续阶段'
      : args.action === 'rollback_to_upstream'
        ? '已退回指定上游节点重做'
        : '已重新执行当前节点'
  set({ notice: makeNotice('success', label) })
  return true
}

export function deriveStalledNodeForRun(
  snapshot: WorkflowRunSnapshot | null,
  fallbackBlueprint: WorkflowBlueprint
): {
  runtime: WorkflowRunSnapshot['nodes'][number]
  node: BlueprintNode
  blueprint: WorkflowBlueprint
} | null {
  if (!snapshot) {
    return null
  }
  const bp = snapshot.blueprintState?.blueprint ?? fallbackBlueprint
  const breakerNodeId = snapshot.blueprintState?.circuitBreaker?.nodeId
  const pendingInput = Boolean(snapshot.blueprintState?.pendingInput)
  const runtime =
    (breakerNodeId ? snapshot.nodes.find((n) => n.nodeId === breakerNodeId) : undefined) ??
    snapshot.nodes.find((n) => n.status === 'Error' || (n.status === 'Paused' && !pendingInput))
  if (!runtime) {
    return null
  }
  const spec = bp.stages.flatMap((s) => s.nodes).find((n) => n.nodeId === runtime.nodeId)
  return spec ? { runtime, node: spec, blueprint: bp } : null
}

export async function executeRestoreBuiltinBlueprints(deps: GateDeps): Promise<boolean> {
  const { get, set, makeNotice } = deps
  try {
    await workflowRpcClient.restoreBuiltinBlueprints()
  } catch (err) {
    set({
      notice: makeNotice('error', err instanceof Error ? err.message : '恢复内置示例模板失败')
    })
    return false
  }
  await get().refreshBlueprintCatalog()
  const restored = get().blueprints.some((blueprint) => blueprint.isBuiltin)
  set({
    notice: makeNotice(
      restored ? 'success' : 'error',
      restored ? '已恢复内置示例模板' : '内置示例模板没有恢复，请重试'
    )
  })
  return restored
}
