import type { WorkflowEventRecord } from '#shared/workflow/workflow-types'
import type { WorkflowEngine } from '../engine/workflow-engine'
import { saveBlueprintState } from './blueprint-scheduler'

export async function recoverBlueprintRuns(engine: WorkflowEngine): Promise<void> {
  for (const run of engine.db.listRuns()) {
    const state = run.blueprintState
    if (
      !state ||
      run.state === 'Cancelled' ||
      run.state === 'Completed' ||
      run.state === 'Paused' ||
      run.state === 'Blocked' ||
      state.sessionHold === 'stalled' ||
      state.sessionHold === 'blocked'
    ) {
      continue
    }
    if (state.pendingReject || state.transitioning) {
      const now = new Date().toISOString()
      const events: WorkflowEventRecord[] = []
      engine.db.transaction(() => {
        state.circuitBreaker = {
          nodeId:
            state.pendingReject?.fromNodeId ??
            state.circuitBreaker?.nodeId ??
            run.spec.nodes[0].nodeId,
          reason: '应用重启导致退回操作中断，已停滞等待人工处理。',
          createdAt: now
        }
        state.sessionHold = 'stalled'
        const node = engine.db.getNode(run.runId, state.circuitBreaker.nodeId)!
        const previous = node.status
        node.status = 'Error'
        node.approvalPhase = null
        node.activeExecutionId = null
        node.pendingRunIntent = 'none'
        node.lastError = {
          code: 'RUNTIME_RESTART_INTERRUPTED',
          message: state.circuitBreaker.reason,
          recoverable: true
        }
        state.pendingReject = null
        state.transitioning = false
        engine.recordStatusTransition(
          node,
          previous,
          'blueprint_recovery_confirmation',
          now,
          events
        )
        saveBlueprintState(engine, run.runId, state, now, events)
        engine.db.updateRunState(run.runId, 'Paused', now)
        events.push(engine.db.appendEvent(run.runId, 'run.lifecycle', { state: 'Paused' }, now))
      })
      engine.broadcastEvents(events)
      continue
    }
    if (
      !engine.db
        .listNodes(run.runId)
        .some((node) => node.status === 'Error' || node.status === 'Paused')
    ) {
      await engine.pumpScheduler(run.runId)
    }
  }
}
