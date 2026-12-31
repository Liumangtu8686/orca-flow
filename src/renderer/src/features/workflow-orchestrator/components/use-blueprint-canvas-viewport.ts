import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react'
import {
  scrollCanvasNodeIntoView,
  type BlueprintCanvasLayout
} from '../utils/blueprint-canvas-layout'
import {
  computeDrawerAvoidance,
  computeFitView,
  zoomAtPoint,
  type CanvasViewport
} from '../utils/blueprint-canvas-viewport'
import { isBlankCanvasTarget, isPointerDragDistance } from './blueprint-canvas-dismiss'

const IDENTITY_VIEWPORT: CanvasViewport = { scale: 1, translateX: 0, translateY: 0 }

export function useBlueprintCanvasViewport(
  layout: BlueprintCanvasLayout,
  selectedNodeId: string | null
): {
  scrollRef: RefObject<HTMLDivElement | null>
  viewport: CanvasViewport
  fitCanvas: () => void
  onPanPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  consumePanDragSuppression: () => boolean
} {
  const [viewport, setViewport] = useState<CanvasViewport>(IDENTITY_VIEWPORT)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const userAdjustedRef = useRef(false)
  const suppressNextClickRef = useRef(false)
  const suppressResetTimerRef = useRef<number | null>(null)
  const panCleanupRef = useRef<(() => void) | null>(null)

  useEffect(
    () => () => {
      panCleanupRef.current?.()
      if (suppressResetTimerRef.current !== null) {
        window.clearTimeout(suppressResetTimerRef.current)
      }
    },
    []
  )

  useEffect(() => {
    const container = scrollRef.current
    if (!container || !selectedNodeId) {
      return
    }
    const rafId = window.requestAnimationFrame(() => {
      scrollCanvasNodeIntoView(container, layout, selectedNodeId)
      if (userAdjustedRef.current) {
        return
      }
      const nodeLayout = layout.nodeById[selectedNodeId]
      const stage = nodeLayout ? layout.stages[nodeLayout.stageIndex] : undefined
      if (!stage || container.clientWidth <= 0 || container.clientHeight <= 0) {
        return
      }
      setViewport(
        computeDrawerAvoidance({
          stageX: stage.x,
          stageY: stage.y,
          stageWidth: stage.width,
          stageHeight: stage.height,
          viewportWidth: container.clientWidth,
          viewportHeight: container.clientHeight
        })
      )
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [selectedNodeId, layout])

  useEffect(() => {
    const container = scrollRef.current
    if (!container) {
      return
    }
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      userAdjustedRef.current = true
      const rect = container.getBoundingClientRect()
      const originX = event.clientX - rect.left
      const originY = event.clientY - rect.top
      setViewport((current) =>
        zoomAtPoint(current, current.scale * (event.deltaY < 0 ? 1.08 : 0.92), originX, originY)
      )
    }
    container.addEventListener('wheel', onWheel, { passive: false })
    return () => container.removeEventListener('wheel', onWheel)
  }, [])

  const fitCanvas = (): void => {
    const container = scrollRef.current
    userAdjustedRef.current = false
    if (!container) {
      return
    }
    setViewport(
      computeFitView(layout.width, layout.height, container.clientWidth, container.clientHeight)
    )
  }

  const consumePanDragSuppression = (): boolean => {
    if (!suppressNextClickRef.current) {
      return false
    }
    suppressNextClickRef.current = false
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current)
      suppressResetTimerRef.current = null
    }
    return true
  }

  const onPanPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !isBlankCanvasTarget(event.target)) {
      return
    }
    panCleanupRef.current?.()
    suppressNextClickRef.current = false
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current)
      suppressResetTimerRef.current = null
    }
    const origin = viewport
    const startX = event.clientX
    const startY = event.clientY
    let dragged = false

    const scheduleSuppressReset = (): void => {
      suppressNextClickRef.current = true
      suppressResetTimerRef.current = window.setTimeout(() => {
        suppressNextClickRef.current = false
        suppressResetTimerRef.current = null
      }, 0)
    }

    const move = (ev: PointerEvent): void => {
      if (!dragged && !isPointerDragDistance(startX, startY, ev.clientX, ev.clientY)) {
        return
      }
      dragged = true
      userAdjustedRef.current = true
      setViewport({
        ...origin,
        translateX: origin.translateX + ev.clientX - startX,
        translateY: origin.translateY + ev.clientY - startY
      })
    }

    const cleanup = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      panCleanupRef.current = null
    }

    const up = (ev: PointerEvent): void => {
      if (!dragged && isPointerDragDistance(startX, startY, ev.clientX, ev.clientY)) {
        dragged = true
      }
      if (dragged) {
        scheduleSuppressReset()
      }
      cleanup()
    }

    const cancel = (): void => {
      if (dragged) {
        scheduleSuppressReset()
      }
      cleanup()
    }

    panCleanupRef.current = cleanup
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
  }

  return { scrollRef, viewport, fitCanvas, onPanPointerDown, consumePanDragSuppression }
}
