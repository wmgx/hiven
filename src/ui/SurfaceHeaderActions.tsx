import { Children, useContext, useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { SurfaceHeaderActionsContext } from './surfaceHeaderActionsContext'

export type { SurfaceHeaderSlots } from './surfaceHeaderActionsContext'

/** Render action controls in the owning surface's header without silently dropping children. */
export function SurfaceHeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(SurfaceHeaderActionsContext).actions
  const actions = Children.toArray(children)
  useEffect(() => {
    if (import.meta.env.DEV && actions.length > 4) console.warn('[hiven] SurfaceHeaderActions recommends at most four action groups.')
  }, [actions.length])
  return slot ? createPortal(actions, slot) : null
}

/** Render the main input beside the command tag. */
export function SurfaceHeaderField({ children }: { children: ReactNode }) {
  const slot = useContext(SurfaceHeaderActionsContext).field
  return slot ? createPortal(children, slot) : null
}

export function SurfaceBreadcrumbs({ items }: { items: Array<{ label: string; onClick: () => void }> }) {
  const slot = useContext(SurfaceHeaderActionsContext).breadcrumbs
  return slot ? createPortal(items.map((item, index) => {
    const isCurrent = index === items.length - 1
    return (
      <span className="surface-shell-crumb" key={index}>
        <span className="surface-shell-crumb-sep" aria-hidden>›</span>
        {isCurrent
          ? <span className="surface-shell-crumb-current">{item.label}</span>
          : <button type="button" onClick={item.onClick}>{item.label}</button>}
      </span>
    )
  }), slot) : null
}

export function SurfaceStatus({ children }: { children: ReactNode }) {
  const slot = useContext(SurfaceHeaderActionsContext).status
  return slot ? createPortal(children, slot) : null
}

export function SurfaceError({ children }: { children: ReactNode }) {
  const slot = useContext(SurfaceHeaderActionsContext).error
  return slot ? createPortal(children, slot) : null
}
