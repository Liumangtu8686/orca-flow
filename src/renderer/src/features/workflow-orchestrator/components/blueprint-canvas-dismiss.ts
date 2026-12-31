import type { MouseEvent } from 'react'

type RejectEndpoints = { fromNodeId: string; toNodeId: string; loopIndex?: number }

export const CANVAS_DRAG_THRESHOLD_PX = 5

const CANVAS_INTERACTIVE_SELECTOR = [
  '[data-canvas-interactive="true"]',
  '[data-testid^="blueprint-node-card-"]',
  '[data-testid="blueprint-node-drawer"]',
  '[data-testid="canvas-rescue-bar"]',
  '[data-testid="blueprint-canvas-zoom"]',
  'button',
  'input',
  'textarea',
  'select',
  'a[href]',
  'label',
  '[role="button"]',
  '[role="tab"]',
  '[role="dialog"]',
  '[contenteditable="true"]'
].join(', ')

export function isBlankCanvasTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false
  }
  return target.closest(CANVAS_INTERACTIVE_SELECTOR) === null
}

export function isPointerDragDistance(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  thresholdPx: number = CANVAS_DRAG_THRESHOLD_PX
): boolean {
  return Math.hypot(endX - startX, endY - startY) > thresholdPx
}

export function onBlankCanvasClick(
  event: MouseEvent<HTMLElement>,
  dismiss?: () => void,
  options?: { wasDragged?: boolean }
): boolean {
  if (options?.wasDragged) {
    return false
  }
  if (isBlankCanvasTarget(event.target)) {
    dismiss?.()
    return true
  }
  return false
}

export function stalledDrawerSignature(
  runId: string | undefined,
  runtime:
    | {
        nodeId: string
        attemptSeq: number
        revision: number
        lastError: { code: string; message: string } | null
      }
    | undefined
): string | null {
  if (!runId || !runtime) {
    return null
  }
  return `${runId}:${runtime.nodeId}:${runtime.attemptSeq}:${runtime.revision}:${runtime.lastError?.code ?? ''}:${runtime.lastError?.message ?? ''}`
}

export function collectTriggeredRejectIds(
  rejectHistory: readonly RejectEndpoints[],
  activeReject: RejectEndpoints | null,
  enabled: boolean
): {
  dropIds: Set<string>
  targetIds: Set<string>
  edgeKeys: Set<string>
  bySourceNodeId: Map<string, { toNodeId: string; loopIndex: number }>
} {
  const dropIds = new Set<string>()
  const targetIds = new Set<string>()
  const edgeKeys = new Set<string>()
  const bySourceNodeId = new Map<string, { toNodeId: string; loopIndex: number }>()
  if (!enabled) {
    return { dropIds, targetIds, edgeKeys, bySourceNodeId }
  }
  const record = (item: RejectEndpoints): void => {
    dropIds.add(item.fromNodeId)
    targetIds.add(item.toNodeId)
    edgeKeys.add(`${item.fromNodeId}->${item.toNodeId}`)
    const prev = bySourceNodeId.get(item.fromNodeId)
    bySourceNodeId.set(item.fromNodeId, {
      toNodeId: item.toNodeId,
      loopIndex: item.loopIndex ?? (prev ? prev.loopIndex + 1 : 1)
    })
  }
  for (const item of rejectHistory) {
    record(item)
  }
  if (activeReject) {
    record(activeReject)
  }
  return { dropIds, targetIds, edgeKeys, bySourceNodeId }
}
