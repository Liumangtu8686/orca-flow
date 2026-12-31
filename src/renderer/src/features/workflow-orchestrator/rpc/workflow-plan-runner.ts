import type { RpcSendParams } from '../../../../../shared/rpc-contract/rpc-send-params'
import type {
  WorkflowBlueprint,
  WorkflowDraftPlanResult,
  WorkflowErrorCode,
  WorkflowEventRecord,
  WorkflowPlanLogEventPayload,
  WorkflowPlanLogStream,
  WorkflowPlanStatusEventPayload
} from '../../../../../shared/workflow/workflow-types'
import { workflowRpcClient } from './workflow-rpc-client'

export type AsyncPlanLogChunk = {
  stream: WorkflowPlanLogStream
  chunk: string
  createdAt: string
}

export type AsyncPlanOutcome =
  | {
      ok: true
      planId: string
      data: WorkflowDraftPlanResult
      persistedBlueprint?: WorkflowBlueprint
    }
  | { ok: false; cancelled: true; detached?: false; planId: string | null }
  | { ok: false; cancelled: false; detached: true; planId: string }
  | {
      ok: false
      cancelled: false
      detached?: false
      planId: string | null
      code: WorkflowErrorCode
      message: string
      detail: string | null
    }

export type AttachAsyncPlanCallbacks = {
  isCancelled?: () => boolean
  onStatus?: (payload: WorkflowPlanStatusEventPayload) => void
  onLog?: (entry: AsyncPlanLogChunk) => void
}

export type RunAsyncWorkflowPlanCallbacks = AttachAsyncPlanCallbacks & {
  onStarted?: (planId: string) => void
  onSubscribeHandle?: (unsubscribe: () => void) => void
}

function asStatusPayload(evt: WorkflowEventRecord): WorkflowPlanStatusEventPayload | null {
  if (evt.type !== 'plan.status_changed') {
    return null
  }
  const rec = evt.payload
  if (typeof rec.planId !== 'string' || typeof rec.status !== 'string') {
    return null
  }
  return rec as unknown as WorkflowPlanStatusEventPayload
}

function asLogPayload(evt: WorkflowEventRecord): WorkflowPlanLogEventPayload | null {
  if (evt.type !== 'plan.log_chunk') {
    return null
  }
  const rec = evt.payload
  if (
    typeof rec.planId !== 'string' ||
    typeof rec.stream !== 'string' ||
    typeof rec.chunk !== 'string'
  ) {
    return null
  }
  return rec as unknown as WorkflowPlanLogEventPayload
}

/**
 * Attaches to an existing planner event stream via `workflow.events.subscribe`.
 * Calling `detach()` only unsubscribes UI listeners without cancelling the main-process task.
 */
export function attachAsyncWorkflowPlanStream(
  params: { planId: string; afterSeq?: number },
  callbacks: AttachAsyncPlanCallbacks = {}
): { detach: () => void; cancelLocal: () => void; promise: Promise<AsyncPlanOutcome> } {
  const { planId, afterSeq = 0 } = params
  let settled = false
  let unsubscribeFn: (() => void) | null = null
  let resolvePromise!: (outcome: AsyncPlanOutcome) => void

  const promise = new Promise<AsyncPlanOutcome>((resolve) => {
    resolvePromise = resolve
  })

  const finish = (outcome: AsyncPlanOutcome): void => {
    if (settled) {
      return
    }
    settled = true
    const unsub = unsubscribeFn
    unsubscribeFn = null
    if (unsub) {
      try {
        unsub()
      } catch {
        // Ignore double-close errors from transport
      }
    }
    resolvePromise(outcome)
  }

  const detach = (): void => {
    finish({ ok: false, cancelled: false, detached: true, planId })
  }

  const cancelLocal = (): void => {
    finish({ ok: false, cancelled: true, planId })
  }

  void workflowRpcClient
    .subscribeEvents(
      { runId: planId, afterSeq, includeLogs: true },
      {
        onEvent: (event) => {
          if (settled) {
            return
          }
          if (callbacks.isCancelled?.()) {
            finish({ ok: false, cancelled: true, planId })
            return
          }
          const logPayload = asLogPayload(event)
          if (logPayload && logPayload.planId === planId) {
            callbacks.onLog?.({
              stream: logPayload.stream,
              chunk: logPayload.chunk,
              createdAt: event.createdAt
            })
            return
          }
          const statusPayload = asStatusPayload(event)
          if (!statusPayload || statusPayload.planId !== planId) {
            return
          }
          callbacks.onStatus?.(statusPayload)
          if (statusPayload.status === 'succeeded' && statusPayload.result) {
            finish({
              ok: true,
              planId,
              data: statusPayload.result,
              ...(statusPayload.persistedBlueprint
                ? { persistedBlueprint: statusPayload.persistedBlueprint }
                : {})
            })
          } else if (statusPayload.status === 'cancelled') {
            finish({ ok: false, cancelled: true, planId })
          } else if (statusPayload.status === 'failed') {
            finish({
              ok: false,
              cancelled: false,
              planId,
              code: statusPayload.errorCode ?? 'INTERNAL_ERROR',
              message: statusPayload.errorMessage ?? 'AI 起草失败，请重试。',
              detail: statusPayload.detail ?? null
            })
          }
        },
        onError: (err) => {
          if (callbacks.isCancelled?.()) {
            finish({ ok: false, cancelled: true, planId })
            return
          }
          finish({
            ok: false,
            cancelled: false,
            planId,
            code: 'INTERNAL_ERROR',
            message: '与后台起草服务的事件连接中断，请重试。',
            detail: err instanceof Error ? err.message : String(err)
          })
        },
        onClose: () => {
          if (settled) {
            return
          }
          if (callbacks.isCancelled?.()) {
            finish({ ok: false, cancelled: true, planId })
            return
          }
          finish({
            ok: false,
            cancelled: false,
            planId,
            code: 'INTERNAL_ERROR',
            message: '起草事件流意外关闭，请重试。',
            detail: null
          })
        }
      }
    )
    .then((handle) => {
      if (settled || callbacks.isCancelled?.()) {
        handle.unsubscribe()
        if (!settled) {
          finish({ ok: false, cancelled: true, planId })
        }
        return
      }
      unsubscribeFn = handle.unsubscribe
    })
    .catch((err) => {
      if (callbacks.isCancelled?.()) {
        finish({ ok: false, cancelled: true, planId })
        return
      }
      finish({
        ok: false,
        cancelled: false,
        planId,
        code: 'INTERNAL_ERROR',
        message: '订阅起草进度流失败，请重试。',
        detail: err instanceof Error ? err.message : String(err)
      })
    })

  return { detach, cancelLocal, promise }
}

/**
 * Starts an async planner task via `workflow.plan.generate` and consumes its
 * `plan.status_changed` / `plan.log_chunk` stream via `workflow.events.subscribe`.
 */
export async function runAsyncWorkflowPlan(
  params: RpcSendParams<'workflow.plan.generate'>,
  callbacks: RunAsyncWorkflowPlanCallbacks = {}
): Promise<AsyncPlanOutcome> {
  const startRes = await workflowRpcClient.generatePlan(params)
  if (!startRes.ok) {
    return {
      ok: false,
      cancelled: startRes.code === 'RUNTIME_RESTART_INTERRUPTED',
      planId: null,
      code: startRes.code,
      message: startRes.message,
      detail: startRes.detail ?? null
    } as AsyncPlanOutcome
  }

  const planId = startRes.data.planId
  if (callbacks.isCancelled?.()) {
    if (!params.requestId || planId !== params.requestId) {
      void workflowRpcClient.cancelPlan({ planId, requestId: planId }).catch(() => {})
    }
    return { ok: false, cancelled: true, planId }
  }
  callbacks.onStarted?.(planId)

  const stream = attachAsyncWorkflowPlanStream({ planId, afterSeq: 0 }, callbacks)
  callbacks.onSubscribeHandle?.(stream.cancelLocal)
  return await stream.promise
}
