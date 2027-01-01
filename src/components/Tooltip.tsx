import { cloneElement, isValidElement, useCallback, useEffect, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'

const SHOW_DELAY_MS = 150
const VIEWPORT_MARGIN = 8
const TRIGGER_GAP = 6

type TooltipPlacement = 'top' | 'bottom'

type TooltipChildProps = {
  ref?: React.Ref<HTMLElement>
  onMouseEnter?: (event: React.MouseEvent) => void
  onMouseLeave?: (event: React.MouseEvent) => void
  onFocus?: (event: React.FocusEvent) => void
  onBlur?: (event: React.FocusEvent) => void
}

function assignRef(ref: React.Ref<HTMLElement> | undefined, node: HTMLElement | null) {
  if (typeof ref === 'function') {
    ref(node)
  } else if (ref && typeof ref === 'object') {
    ;(ref as { current: HTMLElement | null }).current = node
  }
}

function cloneTooltipTrigger(
  child: ReactElement<TooltipChildProps>,
  onNode: (node: HTMLElement | null) => void,
  onShow: () => void,
  onHide: () => void,
): ReactElement<TooltipChildProps> {
  const childProps = child.props as TooltipChildProps
  const childRef = childProps.ref
  return cloneElement(child, {
    ref: (node: HTMLElement | null) => {
      onNode(node)
      assignRef(childRef, node)
    },
    onMouseEnter: (event: React.MouseEvent) => {
      childProps.onMouseEnter?.(event)
      onShow()
    },
    onMouseLeave: (event: React.MouseEvent) => {
      childProps.onMouseLeave?.(event)
      onHide()
    },
    onFocus: (event: React.FocusEvent) => {
      childProps.onFocus?.(event)
      onShow()
    },
    onBlur: (event: React.FocusEvent) => {
      childProps.onBlur?.(event)
      onHide()
    },
  } as TooltipChildProps)
}

/**
 * Lightweight hover/focus tooltip. Clones its single child to attach the
 * trigger events + a measuring ref (no wrapper DOM node, so it never
 * disturbs the child's own layout/flex sizing), then portals a fixed-position
 * bubble to <body> so it always escapes ancestor `overflow` clipping (e.g.
 * scrollable launcher lists).
 */
export function Tooltip({
  label,
  placement = 'top',
  children,
}: {
  label?: string
  placement?: TooltipPlacement
  children: ReactElement<TooltipChildProps>
}) {
  const [triggerEl, setTriggerEl] = useState<HTMLElement | null>(null)
  const [armed, setArmed] = useState(false)
  const [rect, setRect] = useState<DOMRect | null>(null)

  const show = useCallback(() => {
    setArmed(true)
  }, [])

  const hide = useCallback(() => {
    setArmed(false)
    setRect(null)
  }, [])

  useEffect(() => {
    if (!armed || !triggerEl) return
    const timer = setTimeout(() => {
      setRect(triggerEl.getBoundingClientRect())
    }, SHOW_DELAY_MS)
    return () => clearTimeout(timer)
  }, [armed, triggerEl])

  if (!label || !isValidElement(children)) return children ?? null

  const merged = cloneTooltipTrigger(children, setTriggerEl, show, hide)

  return (
    <>
      {merged}
      {armed && rect ? createPortal(<TooltipBubble rect={rect} label={label} placement={placement} />, document.body) : null}
    </>
  )
}

function TooltipBubble({ rect, label, placement }: { rect: DOMRect; label: string; placement: TooltipPlacement }) {
  const fitsAbove = rect.top - TRIGGER_GAP >= VIEWPORT_MARGIN
  const resolvedPlacement: TooltipPlacement = placement === 'top' && !fitsAbove ? 'bottom' : placement
  const top = resolvedPlacement === 'top' ? rect.top - TRIGGER_GAP : rect.bottom + TRIGGER_GAP
  const left = Math.min(
    Math.max(rect.left + rect.width / 2, VIEWPORT_MARGIN),
    window.innerWidth - VIEWPORT_MARGIN,
  )

  return (
    <div
      className="hiven-tooltip"
      role="tooltip"
      style={{
        top,
        left,
        transform: resolvedPlacement === 'top' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
      }}
    >
      {label}
    </div>
  )
}
