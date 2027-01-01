import { usePluginSurfaceIcon } from '../pluginSurface/usePluginSurfaceIcon'
import { consumeLocalEscapeLayer } from '../../utils/localEscapeLayer'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { t, type Locale } from '../../i18n'
import type { PluginSurfaceOpenTarget } from '../../store'
import { ConfirmDialog } from '../../ui/ConfirmDialog'
import { useLauncherEscapeInterceptor } from './launcherEscapeInterceptor'
import { PluginSurfaceRenderer, type PluginSurfaceLeaveActions, type PluginSurfaceLeaveOwner } from '../pluginSurface/PluginSurfaceRenderer'
import { SurfaceShell } from '../pluginSurface/SurfaceShell'
import type { LauncherSurfaceUnsavedChangesReport } from './useLauncherSurfaceBackgroundIdle'

const HEADER_HEIGHT = 56
type LeaveAction = 'back' | 'close'
type SurfaceChanges = { owner: PluginSurfaceLeaveOwner; dirty: boolean; actions: PluginSurfaceLeaveActions }
type PendingLeave = { action: LeaveAction; target: PluginSurfaceOpenTarget; owner: PluginSurfaceLeaveOwner; perform: () => void }

export function GlobalLauncherPluginSurfaceFrame({
  target,
  locale,
  shellHeight,
  autoHeight,
  fillsWindow = false,
  title,
  onBack,
  onClose,
  onUnsavedChangesReport,
}: {
  target: PluginSurfaceOpenTarget
  locale: Locale
  shellHeight: number
  autoHeight?: boolean
  fillsWindow?: boolean
  title: string
  onBack: () => void
  onClose: () => void
  onUnsavedChangesReport?: (report: LauncherSurfaceUnsavedChangesReport) => void
}) {
  const icon = usePluginSurfaceIcon(target)
  const shellRef = useRef<HTMLDivElement>(null)
  const bodyHeight = shellHeight - HEADER_HEIGHT
  const activeTargetRef = useRef(target)
  const mountedRef = useRef(false)
  const changesRef = useRef<SurfaceChanges | null>(null)
  const reportRef = useRef(onUnsavedChangesReport)
  useLayoutEffect(() => {
    activeTargetRef.current = target
    reportRef.current = onUnsavedChangesReport
  }, [target, onUnsavedChangesReport])
  const pendingRef = useRef<PendingLeave | null>(null)
  const [pendingLeave, setPendingLeave] = useState<PendingLeave | null>(null)

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useLayoutEffect(() => () => {
    const changes = changesRef.current
    if (changes) reportRef.current?.({ kind: 'release', target, owner: changes.owner })
    changesRef.current = null
    pendingRef.current = null
    setPendingLeave(null)
  }, [target])

  const onUnsavedChangesChange = useCallback((dirty: boolean, owner: PluginSurfaceLeaveOwner, actions: PluginSurfaceLeaveActions) => {
    if (!mountedRef.current || activeTargetRef.current !== target) return
    if (!owner.isCurrent()) {
      if (changesRef.current?.owner !== owner) return
      changesRef.current = null
      reportRef.current?.({ kind: 'release', target, owner })
    } else {
      changesRef.current = { owner, dirty, actions }
      reportRef.current?.({ kind: 'change', target, owner, dirty })
    }
    if (pendingRef.current && (!dirty || pendingRef.current.owner !== owner || !owner.isCurrent())) {
      pendingRef.current = null
      setPendingLeave(null)
    }
  }, [target])

  const requestLeave = useCallback((action: LeaveAction, requestedOwner?: PluginSurfaceLeaveOwner, requestedActions?: PluginSurfaceLeaveActions) => {
    if (!mountedRef.current || activeTargetRef.current !== target) return
    const changes = changesRef.current
    if (requestedOwner && !requestedOwner.isCurrent()) return
    const owner = requestedOwner ?? (changes?.owner.isCurrent() ? changes.owner : undefined)
    const actions = requestedActions ?? (owner && changes?.owner === owner ? changes.actions : undefined)
    const perform = actions?.[action] ?? (action === 'back' ? onBack : onClose)
    if (changes?.dirty && owner && changes.owner === owner && owner.isCurrent()) {
      if (pendingRef.current) return
      // Capture-phase Escape and chrome navigation share this synchronous revocation.
      // Keep the renderer/draft owner alive so cancelling can resume fresh actions.
      owner.interruptPending?.()
      const pending = { action, target, owner, perform }
      pendingRef.current = pending
      setPendingLeave(pending)
      return
    }
    perform()
  }, [target, onBack, onClose])

  const cancelLeave = useCallback(() => {
    // A retained dismissal from an old dialog cannot dismiss its replacement.
    if (pendingRef.current !== pendingLeave) return
    pendingRef.current = null
    setPendingLeave(null)
  }, [pendingLeave])
  const discardChanges = () => {
    if (!pendingLeave || pendingRef.current !== pendingLeave || !mountedRef.current
      || pendingLeave.target !== activeTargetRef.current
      || changesRef.current?.owner !== pendingLeave.owner || !pendingLeave.owner.isCurrent()) return
    pendingRef.current = null
    reportRef.current?.({ kind: 'release', target, owner: pendingLeave.owner })
    changesRef.current = null
    setPendingLeave(null)
    // Confirmed exits use the raw route captured for this exact surface owner.
    pendingLeave.perform()
  }

  const escapeHandler = useCallback((event: KeyboardEvent): boolean => {
    if (event.key !== 'Escape') return false
    if (pendingRef.current) {
      event.preventDefault()
      event.stopPropagation()
      pendingRef.current = null
      setPendingLeave(null)
      return true
    }
    if (consumeLocalEscapeLayer(event, shellRef.current)) return true
    // Let the editor close its find widget before navigating out of the surface.
    if (event.target instanceof Element && event.target.closest('.monaco-editor')?.querySelector('.find-widget.visible')) return true
    event.preventDefault()
    event.stopPropagation()
    requestLeave('back')
    return true
  }, [requestLeave])
  useLauncherEscapeInterceptor(escapeHandler)

  return (
    <SurfaceShell
      title={title}
      icon={icon}
      onBack={() => requestLeave('back')}
      onClose={() => requestLeave('close')}
      ref={shellRef}
      className="global-launcher-surface-shell flex flex-col min-h-0 outline-none"
      tabIndex={-1}
      style={fillsWindow
        ? { height: '100%', flex: '1 1 0', minWidth: 0 }
        : autoHeight ? { flex: '1 1 auto', height: 'auto' } : { height: shellHeight }}
    >
      <div
        className="global-launcher-body global-launcher-body--surface"
        data-no-drag
        data-launcher-scrollable
        style={
          fillsWindow
            ? { maxHeight: 'none', flex: '1 1 0', minWidth: 0, overflow: 'hidden', touchAction: 'auto' }
            : autoHeight
            // The panel caps the height; the shell body is what scrolls.
            ? { overflow: 'hidden', touchAction: 'auto' }
            : { maxHeight: bodyHeight, height: bodyHeight, overflow: 'hidden', touchAction: 'auto' }
        }
      >
        <PluginSurfaceRenderer
          target={target}
          locale={locale}
          presentation="global-launcher"
          contextSurfaceId="global-launcher"
          onBack={onBack}
          onClose={onClose}
          onUnsavedChangesChange={onUnsavedChangesChange}
          onRequestLeave={requestLeave}
        />
      </div>
      <ConfirmDialog
        open={Boolean(pendingLeave && pendingLeave.target === target && pendingLeave.owner.isCurrent())}
        title={t(locale, 'palette.surfaceDiscardTitle')}
        message={t(locale, 'palette.surfaceDiscardMessage')}
        confirmLabel={t(locale, 'palette.surfaceDiscardConfirm')}
        cancelLabel={t(locale, 'palette.surfaceDiscardCancel')}
        defaultFocus="cancel"
        onConfirm={discardChanges}
        onCancel={cancelLeave}
      />
    </SurfaceShell>
  )
}
