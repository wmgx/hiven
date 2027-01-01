import { useEffect, useRef, type PointerEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { isNativeDesktopRuntime } from '../utils/runtimeEnv'
import { LAUNCHER_PROGRAMMATIC_MOVE_EVENT } from '../workspace/launcherWindowEvents'
import './WindowResizeHandles.css'

export type WindowResizeDirection = 'East' | 'North' | 'NorthEast' | 'NorthWest'
  | 'South' | 'SouthEast' | 'SouthWest' | 'West'

const resizeHandles: ReadonlyArray<{ direction: WindowResizeDirection; edge: string }> = [
  { direction: 'North', edge: 'n' },
  { direction: 'South', edge: 's' },
  { direction: 'West', edge: 'w' },
  { direction: 'East', edge: 'e' },
  { direction: 'NorthWest', edge: 'nw' },
  { direction: 'NorthEast', edge: 'ne' },
  { direction: 'SouthWest', edge: 'sw' },
  { direction: 'SouthEast', edge: 'se' },
]

type ActiveResizeDrag = {
  pointerId: number
  direction: WindowResizeDirection
  startScreenX: number
  startScreenY: number
  startX: number
  startY: number
  startWidth: number
  startHeight: number
  ready: boolean
  pendingFrame: { x: number; y: number; width: number; height: number } | null
  rafId: number | null
}

function computeNextFrame(
  drag: ActiveResizeDrag,
  screenX: number,
  screenY: number,
  minWidth: number,
  minHeight: number,
): { x: number; y: number; width: number; height: number } {
  const dx = screenX - drag.startScreenX
  const dy = screenY - drag.startScreenY
  let x = drag.startX
  let y = drag.startY
  let width = drag.startWidth
  let height = drag.startHeight

  if (drag.direction.includes('East')) {
    width = Math.max(minWidth, drag.startWidth + dx)
  } else if (drag.direction.includes('West')) {
    const nextWidth = Math.max(minWidth, drag.startWidth - dx)
    x = drag.startX + (drag.startWidth - nextWidth)
    width = nextWidth
  }

  if (drag.direction.includes('South')) {
    height = Math.max(minHeight, drag.startHeight + dy)
  } else if (drag.direction.includes('North')) {
    const nextHeight = Math.max(minHeight, drag.startHeight - dy)
    y = drag.startY + (drag.startHeight - nextHeight)
    height = nextHeight
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  }
}

/**
 * Transparent 8-edge window resize hit areas.
 * On macOS / native Tauri, borderless windows ignore `startResizeDragging`, so we
 * track pointer movement and apply atomic top-left-anchored frames via
 * `set_window_frame_top_left` (eliminating top-edge drift and dead edges).
 */
export function WindowResizeHandles({
  inset = 0,
  minWidth = 420,
  minHeight = 300,
  onResizeStart,
  onSouthEastResize,
}: {
  inset?: number
  minWidth?: number
  minHeight?: number
  onResizeStart?: (direction: WindowResizeDirection) => void
  onSouthEastResize?: (size: { width: number; height: number }) => void
}) {
  const dragRef = useRef<ActiveResizeDrag | null>(null)
  const fallbackSeRef = useRef<{ pointerId: number; x: number; y: number; width: number; height: number } | null>(null)

  useEffect(() => () => {
    const drag = dragRef.current
    if (drag?.rafId !== null && drag?.rafId !== undefined) {
      window.cancelAnimationFrame(drag.rafId)
    }
    dragRef.current = null
  }, [])

  const flushAtomicFrame = (drag: ActiveResizeDrag) => {
    drag.rafId = null
    if (dragRef.current !== drag || !drag.ready || !drag.pendingFrame) return
    const frame = drag.pendingFrame
    drag.pendingFrame = null
    window.dispatchEvent(new CustomEvent(LAUNCHER_PROGRAMMATIC_MOVE_EVENT))
    void invoke('set_window_frame_top_left', frame).catch(() => undefined)
  }

  const beginResize = (event: PointerEvent<HTMLDivElement>, direction: WindowResizeDirection) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()

    if (isNativeDesktopRuntime()) {
      event.currentTarget.setPointerCapture(event.pointerId)
      const drag: ActiveResizeDrag = {
        pointerId: event.pointerId,
        direction,
        startScreenX: event.screenX,
        startScreenY: event.screenY,
        startX: 0,
        startY: 0,
        startWidth: window.innerWidth,
        startHeight: window.innerHeight,
        ready: false,
        pendingFrame: null,
        rafId: null,
      }
      dragRef.current = drag
      void import('@tauri-apps/api/window')
        .then(async ({ getCurrentWindow }) => {
          const win = getCurrentWindow()
          const [scale, pos, size] = await Promise.all([win.scaleFactor(), win.outerPosition(), win.outerSize()])
          if (dragRef.current !== drag) return
          const logicalPos = pos.toLogical(scale)
          const logicalSize = size.toLogical(scale)
          drag.startX = logicalPos.x
          drag.startY = logicalPos.y
          drag.startWidth = logicalSize.width
          drag.startHeight = logicalSize.height
          drag.ready = true
          if (drag.pendingFrame) {
            flushAtomicFrame(drag)
          }
        })
        .catch(() => {
          if (dragRef.current === drag) {
            dragRef.current = null
            onResizeStart?.(direction)
          }
        })
      return
    }

    if (direction === 'SouthEast' && onSouthEastResize) {
      event.currentTarget.setPointerCapture(event.pointerId)
      fallbackSeRef.current = {
        pointerId: event.pointerId,
        x: event.screenX,
        y: event.screenY,
        width: window.innerWidth,
        height: window.innerHeight,
      }
      return
    }
    onResizeStart?.(direction)
  }

  const moveResize = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag && drag.pointerId === event.pointerId) {
      if (!drag.ready) return
      drag.pendingFrame = computeNextFrame(drag, event.screenX, event.screenY, minWidth, minHeight)
      if (drag.rafId === null) {
        drag.rafId = window.requestAnimationFrame(() => flushAtomicFrame(drag))
      }
      return
    }
    const se = fallbackSeRef.current
    if (!se || se.pointerId !== event.pointerId) return
    onSouthEastResize?.({
      width: Math.max(minWidth, se.width + event.screenX - se.x),
      height: Math.max(minHeight, se.height + event.screenY - se.y),
    })
  }

  const endResize = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag && drag.pointerId === event.pointerId) {
      if (drag.rafId !== null) {
        window.cancelAnimationFrame(drag.rafId)
        drag.rafId = null
      }
      if (drag.ready && drag.pendingFrame) {
        flushAtomicFrame(drag)
      }
      dragRef.current = null
    }
    if (fallbackSeRef.current?.pointerId === event.pointerId) {
      fallbackSeRef.current = null
    }
  }

  return (
    <div className="window-resize-handles" style={{ inset }} aria-hidden="true" data-no-drag>
      {resizeHandles.map(({ direction, edge }) => (
        <div
          key={direction}
          className={`window-resize-handle window-resize-handle--${edge}`}
          data-no-drag
          onPointerDown={(event) => beginResize(event, direction)}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
        />
      ))}
    </div>
  )
}
