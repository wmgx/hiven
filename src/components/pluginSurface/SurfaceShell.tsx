import { forwardRef, useCallback, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { ArrowLeft, X } from 'lucide-react'
import { SurfaceHeaderActionsContext } from '../../ui/surfaceHeaderActionsContext'
import { WindowFeedback } from '../../ui/WindowFeedback'
import { PluginIcon } from '../../ui/PluginIcon'
import { useT } from '../../i18n'
import { shouldIgnoreImeKeyDown } from '../../utils/imeKeyboard'
import { findSurfaceAction, shortcutKey, shortcutYieldsToSelection, type SurfaceActionDefinition } from '../../ui/surfaceActions'
import { isNativeDesktopRuntime } from '../../utils/runtimeEnv'
import './SurfaceShell.css'

const INTERACTIVE_DRAG_IGNORE = 'button, a, input, textarea, select, [role="button"], [role="combobox"], [data-value-chip], [data-no-drag]'

async function startStandaloneWindowDrag() {
  if (!isNativeDesktopRuntime()) return
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window')
    await getCurrentWindow().startDragging()
  } catch { /* ignore */ }
}

export const SurfaceShell = forwardRef<HTMLDivElement, {
  title: string
  onBack?: () => void
  onClose: () => void
  standalone?: boolean
  children: ReactNode
  className?: string
  style?: CSSProperties
  tabIndex?: number
  actions?: ReactNode
  titleId?: string
  icon?: string
}>(function SurfaceShell({ title, onBack, onClose, standalone, children, actions, icon, titleId, className = '', ...props }, ref) {
  const tWorkspace = useT('workspace')
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  const [field, setField] = useState<HTMLDivElement | null>(null)
  const [breadcrumbs, setBreadcrumbs] = useState<HTMLDivElement | null>(null)
  const [footer, setFooter] = useState<HTMLDivElement | null>(null)
  const [status, setStatus] = useState<HTMLDivElement | null>(null)
  const [error, setError] = useState<HTMLDivElement | null>(null)
  const registeredActions = useRef(new Map<object, RefObject<readonly SurfaceActionDefinition[]>>())
  const registerActions = useCallback((owner: object, value: RefObject<readonly SurfaceActionDefinition[]>) => {
    registeredActions.current.set(owner, value)
    return () => { if (registeredActions.current.get(owner) === value) registeredActions.current.delete(owner) }
  }, [])
  const slots = useMemo(() => ({ actions: slot, field, breadcrumbs, footer, status, error, registerActions }), [slot, field, breadcrumbs, footer, status, error, registerActions])
  const handleHeaderPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!standalone || event.button !== 0 || event.detail > 1) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest(INTERACTIVE_DRAG_IGNORE)) return
    event.preventDefault()
    void startStandaloneWindowDrag()
  }, [standalone])

  return <div {...props} ref={ref} className={`surface-chrome ${className}`} onKeyDownCapture={event => {
    // Inside Monaco, CtrlCmd+Enter / CtrlCmd+Shift+Enter / CtrlCmd+K are consumed by Monaco's
    // built-in bindings before bubbling; intercept them in capture so surface footer actions win.
    if (event.defaultPrevented || event.repeat || shouldIgnoreImeKeyDown(event, { current: false })) return
    const field = event.target
    if (!(field instanceof Element) || !field.closest('.monaco-editor')) return
    const key = shortcutKey(event)
    if (key !== 'mod+enter' && key !== 'mod+shift+enter' && key !== 'mod+k') return
    if (field.closest('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]')) return
    const action = findSurfaceAction([...registeredActions.current.values()].flatMap(value => value.current), key)
    if (action) {
      event.preventDefault(); event.stopPropagation(); void action.run('shortcut')
    }
  }} onKeyDown={event => {
    const field = event.target
    if (event.defaultPrevented || event.repeat || shouldIgnoreImeKeyDown(event, { current: false })) return
    const key = shortcutKey(event)
    const shortcutOwnedByControl = field instanceof Element && (
      field.getAttribute('aria-expanded') === 'true' || Boolean(field.closest('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]'))
      || (key === 'enter' && Boolean(field.closest('button, [role="button"]')))
    )
    const action = !shortcutOwnedByControl
      ? findSurfaceAction([...registeredActions.current.values()].flatMap(value => value.current), key)
      : undefined
    if (action && !shortcutYieldsToSelection(event, key)) {
      event.preventDefault(); event.stopPropagation(); void action.run('shortcut'); return
    }
    if (onBack && event.key === 'Backspace' && (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
      && field.hasAttribute('data-command-input') && !field.value) {
      event.preventDefault(); event.stopPropagation(); onBack()
    }
  }}>
    <div className="surface-chrome-header" data-value-chips onPointerDown={handleHeaderPointerDown}>
      {standalone && !onBack ? (
        <div className="surface-shell-tag is-static" id={titleId} data-no-drag><PluginIcon icon={icon} title={title} small /><span className="surface-shell-title">{title}</span></div>
      ) : (
        <button type="button" className="surface-shell-tag" id={titleId} title={tWorkspace('back')} data-no-drag onClick={onBack ?? onClose}><ArrowLeft size={13} className="surface-shell-back-ico" aria-hidden /><PluginIcon icon={icon} title={title} small /><span className="surface-shell-title">{title}</span></button>
      )}
      <div ref={setBreadcrumbs} className="surface-shell-breadcrumbs" data-no-drag />
      <div ref={setField} className="surface-chrome-field" />
      <div ref={setSlot} className="surface-chrome-actions" data-no-drag>{actions}</div>
      {standalone && !onBack && (
        <button type="button" className="surface-shell-close" aria-label={tWorkspace('close')} title={tWorkspace('close')} data-no-drag onClick={onClose}>
          <X size={14} aria-hidden />
        </button>
      )}
    </div>
    <div ref={setError} className="surface-shell-error" role="alert" />
    <SurfaceHeaderActionsContext.Provider value={slots}>
      <WindowFeedback />
      <div className="surface-chrome-body" data-no-drag>{children}</div>
      <footer className="surface-shell-footer" data-no-drag><div ref={setStatus} className="surface-shell-status" role="status" /><div ref={setFooter} className="surface-shell-footer-actions" /></footer>
    </SurfaceHeaderActionsContext.Provider>
  </div>
})
