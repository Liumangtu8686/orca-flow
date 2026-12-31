import type {
  BlueprintNode,
  WorkflowBlueprintRecoverParams,
  WorkflowBlueprintRecoverResult
} from '#shared/workflow/workflow-phase6a-types'
import type {
  NodeRuntimeRecord,
  WorkflowEventRecord,
  WorkflowMutationResult,
  WorkflowRunRecord,
  WorkflowRunSnapshot
} from '#shared/workflow/workflow-types'
import { generateLowercaseId } from '#shared/workflow/workflow-validation'
import type { WorkflowEngine } from '../engine/workflow-engine'
import { checkMutationHeaderGuards, failMutation } from '../engine/workflow-interventions'
import { syncBoardMarkdownFile } from '../engine/workflow-run-board'
import { isDirectRepoRun } from '../sandbox/workspace-track'
import { requestBlueprintReject, saveBlueprintState } from './blueprint-scheduler'
import { finishBlueprintRejection } from './blueprint-settlement'

function findStageIndex(run: WorkflowRunRecord, nodeId: string): number {
  return (
    run.blueprintState?.blueprint.stages.findIndex((stage) =>
      stage.nodes.some((candidate) => candidate.nodeId === nodeId)
    ) ?? -1
  )
}

function applyPromptOverrideInRun(
  run: WorkflowRunRecord,
  nodeId: string,
  overrideText: string
): BlueprintNode | null {
  const trimmed = overrideText.trim()
  if (!trimmed || !run.blueprintState) {
    return null
  }
  let updatedBlueprintNode: BlueprintNode | null = null
  run.blueprintState.blueprint = {
    ...run.blueprintState.blueprint,
    stages: run.blueprintState.blueprint.stages.map((stage) => ({
      ...stage,
      nodes: stage.nodes.map((candidate) => {
        if (candidate.nodeId !== nodeId) {
          return candidate
        }
        updatedBlueprintNode =
          candidate.nodeKind === 'shell'
            ? { ...candidate, command: trimmed }
            : candidate.nodeKind === 'ai'
              ? { ...candidate, prompt: trimmed }
              : { ...candidate, instructions: trimmed }
        return updatedBlueprintNode
      })
    }))
  }
  run.spec = {
    ...run.spec,
    nodes: run.spec.nodes.map((spec) =>
      spec.nodeId === nodeId ? { ...spec, prompt: trimmed } : spec
    )
  }
  return updatedBlueprintNode
}

function resetNodeAndDownstreamStages(
  engine: WorkflowEngine,
  run: WorkflowRunRecord,
  targetNodeId: string,
  stageIdx: number,
  clearSession: boolean,
  reason: string,
  now: string,
  events: WorkflowEventRecord[]
): void {
  const state = run.blueprintState!
  const resetIds = new Set<string>([targetNodeId])
  for (const stage of state.blueprint.stages.slice(stageIdx + 1)) {
    for (const candidate of stage.nodes) {
      resetIds.add(candidate.nodeId)
    }
  }
  for (const candidate of engine.db.listNodes(run.runId)) {
    if (!resetIds.has(candidate.nodeId)) {
      continue
    }
    if (candidate.currentManifestId) {
      engine.db.markManifestSuperseded(candidate.currentManifestId)
    }
    const isTarget = candidate.nodeId === targetNodeId
    const prevStatus = candidate.status
    Object.assign(candidate, {
      status: 'Idle',
      activeExecutionId: null,
      pendingRunIntent: 'none',
      approvalPhase: null,
      currentManifestId: null,
      pendingApprovalManifestId: null,
      worktreePath: null,
      worktreeBranch: null,
      consumedInputs: [],
      promptOverride: null,
      nativeSessionId: isTarget && !clearSession ? candidate.nativeSessionId : null,
      lastError: null,
      finishedAt: null
    })
    engine.recordStatusTransition(
      candidate,
      prevStatus,
      isTarget ? reason : 'blueprint_downstream_reset',
      now,
      events
    )
  }
  state.stageIndex = stageIdx
  state.generation += 1
  state.sessionHold = null
  state.circuitBreaker = null
  state.pendingReject = null
  state.pendingInput = null
  state.transitioning = false
  if (clearSession) {
    state.freshSessionNodes = { ...state.freshSessionNodes, [targetNodeId]: true }
  } else if (state.freshSessionNodes) {
    delete state.freshSessionNodes[targetNodeId]
  }
}

async function cleanupNodeSandboxIfIsolated(
  engine: WorkflowEngine,
  run: WorkflowRunRecord,
  node: NodeRuntimeRecord
): Promise<void> {
  if (!node.worktreePath || isDirectRepoRun(run)) {
    return
  }
  const spec = run.spec.nodes.find((item) => item.nodeId === node.nodeId)
  await engine.sandbox.teardownWorktreeSafely({
    repoPath: run.repoPath,
    runId: run.runId,
    nodeId: node.nodeId,
    attemptSeq: node.attemptSeq,
    worktreePath: node.worktreePath,
    worktreeBranch: node.worktreeBranch,
    workspaceKind: spec?.workspacePolicy === 'ephemeral_dir' ? 'ephemeral_dir' : 'git_worktree'
  })
}

function syncUpdatedNodeToStoredBlueprint(
  engine: WorkflowEngine,
  blueprintId: string,
  nodeId: string,
  overrideText: string
): boolean {
  const existing = engine.db.blueprints.getBlueprint(blueprintId)
  const trimmed = overrideText.trim()
  if (!existing || !trimmed) {
    return false
  }
  let matched = false
  const nextStages = existing.stages.map((stage) => ({
    ...stage,
    nodes: stage.nodes.map((candidate) => {
      if (candidate.nodeId !== nodeId) {
        return candidate
      }
      matched = true
      if (candidate.nodeKind === 'shell') {
        return { ...candidate, command: trimmed }
      }
      if (candidate.nodeKind === 'ai') {
        return { ...candidate, prompt: trimmed }
      }
      return { ...candidate, instructions: trimmed }
    })
  }))
  if (!matched) {
    return false
  }
  engine.db.blueprints.putBlueprint({
    ...existing,
    stages: nextStages,
    revision: existing.revision + 1,
    updatedAt: new Date().toISOString()
  })
  return true
}

export async function recoverBlueprintNode(
  engine: WorkflowEngine,
  readSnapshot: (runId: string) => WorkflowRunSnapshot | null,
  params: WorkflowBlueprintRecoverParams
): Promise<WorkflowMutationResult<WorkflowBlueprintRecoverResult>> {
  const snapRun = engine.db.getRun(params.runId)
  const snapNode = engine.db.getNode(params.runId, params.nodeId)
  if (!snapRun || !snapRun.blueprintState) {
    return failMutation('RUN_NOT_FOUND', 'Run not found')
  }
  if (!snapNode) {
    return failMutation('NODE_NOT_FOUND', 'Node not found')
  }
  if (params.action === 'rerun_node') {
    await cleanupNodeSandboxIfIsolated(engine, snapRun, snapNode)
  }

  let blueprintUpdated = false
  const events: WorkflowEventRecord[] = []
  const err = await engine.withRunLock(params.runId, () =>
    engine.db.transaction((): WorkflowMutationResult<never> | null => {
      const run = engine.db.getRun(params.runId)
      const node = engine.db.getNode(params.runId, params.nodeId)
      const state = run?.blueprintState
      if (!run || !state || !node) {
        return failMutation('RUN_NOT_FOUND', 'Run not found')
      }
      if (run.state === 'Cancelled' || state.transitioning || state.pendingReject) {
        return failMutation('INVALID_STATE_TRANSITION', 'Run is cancelled or busy')
      }
      const guard = checkMutationHeaderGuards(params, node)
      if (guard) {
        return guard
      }
      const stageIdx = findStageIndex(run, node.nodeId)
      if (stageIdx === -1) {
        return failMutation('NODE_NOT_FOUND', 'Node stage not found')
      }
      const now = new Date().toISOString()

      if (params.action === 'skip_node') {
        const prevStatus = node.status
        const nodeSpec = state.blueprint.stages[stageIdx]?.nodes.find(
          (n) => n.nodeId === node.nodeId
        )
        node.status = 'Skipped'
        node.approvalPhase = null
        node.pendingApprovalManifestId = null
        node.activeExecutionId = null
        node.pendingRunIntent = 'none'
        node.lastError = null
        node.finishedAt = now
        state.circuitBreaker = null
        state.sessionHold = null
        state.pendingInput = null
        state.pendingReject = null
        state.transitioning = false
        engine.db.insertBoardEntry({
          id: generateLowercaseId('brd'),
          runId: run.runId,
          kind: 'decision',
          authorNodeId: node.nodeId,
          authorLabel: '人工跳过',
          content:
            params.comment?.trim() ||
            `人工跳过节点「${nodeSpec?.title ?? node.nodeId}」，继续执行后续阶段。`,
          artifactPath: null,
          artifactMime: null,
          pinned: true,
          createdAt: now
        })
        engine.recordStatusTransition(node, prevStatus, 'human_skip_stalled', now, events)
        saveBlueprintState(engine, run.runId, state, now, events)
        engine.updateRunLifecycleInTx({ ...run, blueprintState: state }, now, events)
        return null
      }

      if (params.action === 'rerun_node') {
        if (params.promptOverride?.trim()) {
          applyPromptOverrideInRun(run, node.nodeId, params.promptOverride)
          engine.db.updateRunSpec(run.runId, run.spec, now)
          if (params.syncToBlueprint) {
            blueprintUpdated = syncUpdatedNodeToStoredBlueprint(
              engine,
              state.blueprintId,
              node.nodeId,
              params.promptOverride
            )
          }
        }
        resetNodeAndDownstreamStages(
          engine,
          run,
          node.nodeId,
          stageIdx,
          params.clearSession === true,
          'human_rerun_node',
          now,
          events
        )
        engine.db.updateRunState(run.runId, 'Running', now)
        events.push(engine.db.appendEvent(run.runId, 'run.lifecycle', { state: 'Running' }, now))
        saveBlueprintState(engine, run.runId, state, now, events)
        return null
      }

      const targetNodeId = params.targetNodeId?.trim() || ''
      const targetStageIdx = findStageIndex(run, targetNodeId)
      if (!targetNodeId || targetStageIdx === -1 || targetStageIdx >= stageIdx) {
        return failMutation('SCHEMA_VALIDATION_FAILED', '请选择当前节点之前的上游节点进行退回')
      }
      state.circuitBreaker = null
      state.sessionHold = null
      state.pendingInput = null
      state.transitioning = false
      state.pendingReject = null
      if (params.clearSession === true) {
        state.freshSessionNodes = { ...state.freshSessionNodes, [targetNodeId]: true }
        const targetRuntime = engine.db.getNode(run.runId, targetNodeId)
        if (targetRuntime) {
          targetRuntime.nativeSessionId = null
          engine.db.upsertNode(targetRuntime, now)
        }
      } else if (state.freshSessionNodes) {
        delete state.freshSessionNodes[targetNodeId]
      }
      const feedback = params.comment?.trim() || '人工退回上游重新处理'
      engine.db.insertBoardEntry({
        id: generateLowercaseId('brd'),
        runId: run.runId,
        kind: 'decision',
        authorNodeId: node.nodeId,
        authorLabel: '人工退回',
        content: feedback,
        artifactPath: null,
        artifactMime: null,
        pinned: true,
        createdAt: now
      })
      const rejectKey = `${node.nodeId}:${targetNodeId}`
      if (state.rejectCounts[rejectKey]) {
        delete state.rejectCounts[rejectKey]
      }
      requestBlueprintReject(engine, run, node, feedback, now, events, {
        targetNodeIdOverride: targetNodeId,
        bypassLoopLimit: true
      })
      engine.db.updateRunState(run.runId, 'Running', now)
      events.push(engine.db.appendEvent(run.runId, 'run.lifecycle', { state: 'Running' }, now))
      saveBlueprintState(engine, run.runId, state, now, events)
      return null
    })
  )
  if (err) {
    return err
  }
  engine.broadcastEvents(events)
  if (params.action === 'skip_node' || params.action === 'rollback_to_upstream') {
    await syncBoardMarkdownFile(engine.db, engine.sandbox.getRunDataRoot(), params.runId).catch(
      () => {}
    )
  }
  if (params.action === 'rollback_to_upstream') {
    await finishBlueprintRejection(engine, params.runId, params.nodeId)
  }
  await engine.pumpScheduler(params.runId)
  return {
    ok: true,
    data: {
      action: params.action,
      snapshot: readSnapshot(params.runId),
      ...(blueprintUpdated ? { blueprintUpdated: true } : {})
    }
  }
}
