import { usePluginSurfaceIcon } from './pluginSurface/usePluginSurfaceIcon'
import { consumeLocalEscapeLayer, hasOpenHostOverlay } from '../utils/localEscapeLayer'
import { isShortcutRecordingLeaseActive } from '../hotkeys/pageReload'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppStore, type PluginSurfaceOpenTarget } from '../store'
import type { PluginSettingsSource } from '../workspace/pluginSettingsStore'
import { markSurfaceInstanceState, upsertSurfaceInstance } from '../surfaces/registry'
import { pluginSurfaceInstanceId, pluginSurfaceWindowLabel } from '../workspace/pluginSurfaceWindows'
import { hideCurrentPluginSurfaceWindow, hidePluginSurfaceWindow } from '../workspace/windowManager/pluginSurfaceWindows'
import { X } from 'lucide-react'
import { useT, t as translate } from '../i18n'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { invoke } from '@tauri-apps/api/core'
import { PluginSettingsDialog } from './LazyPluginSettingsDialog'
import { PluginSurfaceRenderer, type PluginSurfaceLeaveOwner } from './pluginSurface/PluginSurfaceRenderer'
import { usePluginSurfaceTitle } from './pluginSurface/usePluginSurfaceTitle'
import { SurfaceShell } from './pluginSurface/SurfaceShell'
import { WindowResizeHandles } from './WindowResizeHandles'
import { keepStickyFieldFocus } from './launcher/stickyFieldFocus'
import { finishImeComposition, startImeComposition } from '../utils/imeKeyboard'
import { useResolvedTheme } from './useResolvedTheme'
import { hasTauriBridge } from '../utils/runtimeEnv'
import { pluginRegistry } from '../workspace/pluginRegistry'
import { usePluginPageFit } from './pluginSurface/usePluginPageFit'
import { useLiftOnKeep, usePluginPageExpiry, useReportFirstFrame } from './pluginSurface/usePluginPageLifecycle'
import './PluginSurfaceWindow.css'

type WindowEntry = { id: string; target: PluginSurfaceOpenTarget; mount?: number }

export const PLUGIN_SURFACE_HANDOFF_UPDATED_EVENT = 'plugin-surface:handoff-updated'
export const DEGRADED_HANDOFF_FALLBACK_POLL_MS = 1000

export type PluginSurfaceHandoffUpdatedPayload = {
  windowLabel?: string
  id?: string
  status?: string
}

export type PluginSurfaceHandoffMonitorOptions = {
  expectedWindowLabel: string | null
  isTauri: boolean
  isWebNativeBridge: boolean
  onCheck: () => void
  isAlive: () => boolean
  win?: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setInterval' | 'clearInterval'>
  doc?: Pick<Document, 'hidden' | 'hasFocus' | 'addEventListener' | 'removeEventListener'>
  listenHandoffUpdated?: (
    handler: (event: { payload?: PluginSurfaceHandoffUpdatedPayload | null }) => void,
  ) => Promise<() => void>
  listenWindowFocusChanged?: (
    handler: (focused: boolean) => void,
  ) => Promise<() => void>
}

// eslint-disable-next-line react-refresh/only-export-components
export function attachPluginSurfaceHandoffMonitor({
  expectedWindowLabel,
  isTauri,
  isWebNativeBridge,
  onCheck,
  isAlive,
  win = window,
  doc = document,
  listenHandoffUpdated,
  listenWindowFocusChanged,
}: PluginSurfaceHandoffMonitorOptions): () => void {
  let fallbackTimer: ReturnType<Window['setInterval']> | null = null
  // Native desktop Tauri uses push events with zero polling timers. Only fall back to
  // low-frequency polling when running through the web validation bridge (where native
  // emit_to targets the native window rather than the browser tab) or if event listen fails.
  let useDegradedFallback = isTauri && isWebNativeBridge
  let windowFocused = typeof doc.hasFocus === 'function' ? doc.hasFocus() : true
  const isActive = () => !doc.hidden && windowFocused

  const stopFallbackPolling = () => {
    if (fallbackTimer !== null) {
      win.clearInterval(fallbackTimer)
      fallbackTimer = null
    }
  }
  const startFallbackPolling = () => {
    if (!isAlive() || !useDegradedFallback || fallbackTimer !== null) return
    fallbackTimer = win.setInterval(() => { onCheck() }, DEGRADED_HANDOFF_FALLBACK_POLL_MS)
  }
  const syncFallbackPolling = () => {
    if (!isAlive()) return
    if (useDegradedFallback && isActive()) {
      startFallbackPolling()
    } else {
      stopFallbackPolling()
    }
  }

  const onFocus = () => {
    windowFocused = true
    onCheck()
    syncFallbackPolling()
  }
  const onBlur = () => {
    windowFocused = false
    syncFallbackPolling()
  }
  const onVisibilityChange = () => {
    if (!doc.hidden) onCheck()
    syncFallbackPolling()
  }

  onCheck()
  syncFallbackPolling()
  win.addEventListener('focus', onFocus)
  win.addEventListener('blur', onBlur)
  doc.addEventListener('visibilitychange', onVisibilityChange)

  let disposed = false
  let unlistenTauriFocus: (() => void) | undefined
  let unlistenHandoffUpdated: (() => void) | undefined

  if (isTauri) {
    const focusSubscription = listenWindowFocusChanged
      ? listenWindowFocusChanged((focused) => {
          if (disposed || !isAlive()) return
          windowFocused = focused
          if (focused) onCheck()
          syncFallbackPolling()
        })
      : import('@tauri-apps/api/window').then(({ getCurrentWindow }) =>
          getCurrentWindow().onFocusChanged(({ payload: focused }) => {
            if (disposed || !isAlive()) return
            windowFocused = focused
            if (focused) onCheck()
            syncFallbackPolling()
          }),
        )

    void focusSubscription
      .then((cleanup) => {
        if (disposed || !isAlive()) cleanup()
        else unlistenTauriFocus = cleanup
      })
      .catch(() => undefined)

    if (expectedWindowLabel && !useDegradedFallback) {
      const handleEvent = (event: { payload?: PluginSurfaceHandoffUpdatedPayload | null }) => {
        if (disposed || !isAlive()) return
        const payload = event.payload
        if (payload?.windowLabel && payload.windowLabel !== expectedWindowLabel) return
        onCheck()
      }
      const eventSubscription = listenHandoffUpdated
        ? listenHandoffUpdated(handleEvent)
        : import('@tauri-apps/api/event').then(({ listen }) =>
            listen<PluginSurfaceHandoffUpdatedPayload>(PLUGIN_SURFACE_HANDOFF_UPDATED_EVENT, handleEvent),
          )

      void eventSubscription
        .then((cleanup) => {
          if (disposed || !isAlive()) {
            cleanup()
            return
          }
          unlistenHandoffUpdated = cleanup
          // Re-check once after subscribing so an update emitted during mount cannot be missed.
          onCheck()
        })
        .catch(() => {
          if (disposed || !isAlive()) return
          useDegradedFallback = true
          syncFallbackPolling()
        })
    }
  }

  return () => {
    disposed = true
    stopFallbackPolling()
    win.removeEventListener('focus', onFocus)
    win.removeEventListener('blur', onBlur)
    doc.removeEventListener('visibilitychange', onVisibilityChange)
    unlistenTauriFocus?.()
    unlistenHandoffUpdated?.()
  }
}

export function PluginSurfaceWindow() {
  const bodyRef = useRef<HTMLDivElement>(null)
  const locale = useAppStore((s) => s.locale)
  const theme = useResolvedTheme()
  const fontSize = useAppStore((s) => s.settings.fontSize)
  const t = useT('workspace')
  const baseTarget = useMemo(() => parseTargetFromUrl(), [])
  type Entry = WindowEntry
  type Request = { id: string; initialText: string; status: string }
  // Set by whoever created the window; plugins are not loaded yet at this point.
  const page = useMemo(() => new URLSearchParams(window.location.search).get('page') === '1', [])
  const frameRef = useRef<HTMLDivElement>(null)
  // Until the user keeps it, a page is one step of the launcher: Esc goes back there.
  const [kept, setKept] = useState(false)
  const [active, setActive] = useState<Entry | null>(null)
  const activeRef = useRef<Entry | null>(null)
  const [pending, setPending] = useState<Request | null>(null)
  const pendingRef = useRef<Request | null>(null)
  const [staged, setStaged] = useState<Entry | null>(null)
  const fitRef = useRef<(() => Promise<void>) | null>(null)
  const stagedRef = useRef<Entry | null>(null)
  const settlingRef = useRef(false)
  // The user closed this window and left nothing unsaved: new contents need no confirmation.
  const closedRef = useRef(false)
  const dirtyRef = useRef(false)
  const aliveRef = useRef(false)
  const triggerCheckRef = useRef<(() => void) | null>(null)
  const consumeDeferredRecheckRef = useRef<(() => void) | null>(null)
  const retryTimerRef = useRef<number | null>(null)
  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
  }, [])
  const scheduleRetry = useCallback(() => {
    if (!aliveRef.current || retryTimerRef.current !== null) return
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null
      triggerCheckRef.current?.()
    }, DEGRADED_HANDOFF_FALLBACK_POLL_MS)
  }, [])
  const draftRevision = useRef(0)
  const draftInstance = useRef<number | null>(null)
  const draftReportRef = useRef<{ generation: string; revision: number; dirty: boolean } | null>(null)
  const flushDraftReport = useCallback(async () => {
    const report = draftReportRef.current
    if (!report || !isTauriRuntime()) return
    try {
      if (draftInstance.current === null) draftInstance.current = await invoke<number>('plugin_surface_draft_instance')
      await invoke('plugin_surface_draft_report', { ...report, instance: draftInstance.current })
      if (draftReportRef.current === report) draftReportRef.current = null
    } catch {
      // Retry transiently failed draft reports without dropping the latest dirty state.
      scheduleRetry()
    }
  }, [scheduleRetry])
  const reportDraft = useCallback((entry: WindowEntry, dirty: boolean, owner: PluginSurfaceLeaveOwner) => {
    // Cleanup, hidden owners, and staging are not statements that the active draft is empty.
    if (activeRef.current !== entry || !owner.isCurrent()) return
    dirtyRef.current = dirty
    draftReportRef.current = { generation: entry.id, revision: ++draftRevision.current, dirty }
    void flushDraftReport()
  }, [flushDraftReport])
  const [targetReady, setTargetReady] = useState(false)
  const target = active?.target ?? staged?.target ?? baseTarget
  const title = usePluginSurfaceTitle(target, locale)
  const clearPending = useCallback(() => {
    pendingRef.current = null
    stagedRef.current = null
    setPending(null)
    setStaged(null)
    if (!activeRef.current && baseTarget) {
      const entry = { id: 'initial', target: baseTarget }
      activeRef.current = entry
      setActive(entry)
    }
  }, [baseTarget])
  const rejectPending = useCallback(async () => {
    const request = pendingRef.current
    if (!request || settlingRef.current) return
    settlingRef.current = true
    try { await invoke('plugin_surface_handoff_finish', { id: request.id, accepted: false }) }
    finally {
      settlingRef.current = false
      if (aliveRef.current && pendingRef.current === request) clearPending()
      consumeDeferredRecheckRef.current?.()
    }
  }, [clearPending])
  /** Start the hidden page over, still loaded, unless it holds unsaved work. */
  const resetPage = useCallback(() => {
    const current = activeRef.current
    if (!page || !baseTarget || !current || dirtyRef.current || pendingRef.current) return
    const entry = { id: current.id, target: baseTarget, mount: (current.mount ?? 0) + 1 }
    activeRef.current = entry
    setActive(entry)
    // Hidden windows get no resize callbacks: settle the height before the next showing.
    window.setTimeout(() => { void fitRef.current?.() }, 300)
  }, [baseTarget, page])
  const hide = useCallback(async () => {
    if (settlingRef.current) return
    await rejectPending().catch(() => undefined)
    closedRef.current = true
    setKept(false)
    await hideCurrentWindow(baseTarget)
    resetPage()
  }, [baseTarget, rejectPending, resetPage])
  const back = useCallback(async () => {
    if (!page || kept) return hide()
    if (settlingRef.current) return
    await rejectPending().catch(() => undefined)
    closedRef.current = true
    await invoke('leave_plugin_page_window').catch((error) => {
      console.warn('[hiven] Could not return to the launcher:', error)
      return hideCurrentWindow(baseTarget)
    })
  }, [baseTarget, hide, kept, page, rejectPending])
  const stageRequest = useCallback((request: Request) => {
    if (!baseTarget || pendingRef.current !== request || settlingRef.current) return
    const entry = { id: request.id, target: { ...baseTarget, initialText: request.initialText } }
    stagedRef.current = entry
    setStaged(entry)
  }, [baseTarget])
  const ready = useCallback(async (entry: Entry, ok: boolean) => {
    const request = pendingRef.current
    if (!request || stagedRef.current !== entry || entry.id !== request.id || settlingRef.current) return
    settlingRef.current = true
    let failed = false
    try {
      if (ok) await fitRef.current?.()
      const status = await invoke<string>('plugin_surface_handoff_finish', { id: request.id, accepted: ok }).catch(() => invoke<string>('plugin_surface_handoff_status', { label: pluginSurfaceWindowLabel(entry.target), id: request.id }))
      if (!aliveRef.current || pendingRef.current !== request || stagedRef.current !== entry) return
      if (status === 'accepted') {
        closedRef.current = false
        dirtyRef.current = false
        setKept(false)
        activeRef.current = entry
        setActive(entry)
      }
      clearPending()
    } catch {
      // Retain both trees while receipt delivery is uncertain; next event/focus or retry recovers it.
      failed = true
    } finally {
      settlingRef.current = false
      if (failed) scheduleRetry()
      else consumeDeferredRecheckRef.current?.()
    }
  }, [clearPending, scheduleRetry])

  useEffect(() => {
    aliveRef.current = true
    let busy = false
    let recheckPending = false
    let initialized = false
    const expectedWindowLabel = baseTarget ? pluginSurfaceWindowLabel(baseTarget) : null
    const check = async () => {
      if (!aliveRef.current || !baseTarget) return
      if (busy || settlingRef.current) {
        recheckPending = true
        return
      }
      busy = true
      try {
        await flushDraftReport()
        // Check only the receipt while waiting; do not shuttle a large snapshot
        // through IPC while the user considers the old draft.
        const previous = pendingRef.current
        if (previous) {
          const status = await invoke<string>('plugin_surface_handoff_status', { label: pluginSurfaceWindowLabel(baseTarget), id: previous.id })
          if (!aliveRef.current || settlingRef.current || pendingRef.current !== previous) return
          if (status === 'pending') return
          const entry = stagedRef.current
          if (status === 'accepted' && entry?.id === previous.id) {
            activeRef.current = entry
            setActive(entry)
          }
          clearPending()
        }
        const request = isTauriRuntime() ? await invoke<Request | null>('plugin_surface_handoff_peek') : null
        if (!aliveRef.current || settlingRef.current) return
        if (request && !pendingRef.current) {
          pendingRef.current = request
          setPending(request)
          if (!activeRef.current || ((closedRef.current || page) && !dirtyRef.current)) stageRequest(request)
        }
        if (!initialized) {
          initialized = true
          if (!request) {
            const entry = { id: 'initial', target: baseTarget }
            activeRef.current = entry
            setActive(entry)
          }
          setTargetReady(true)
        }
      } catch {
        // A failed read must never replace the existing draft.
        if (!initialized) setTargetReady(true)
      } finally {
        busy = false
        if (recheckPending && aliveRef.current && !settlingRef.current) {
          recheckPending = false
          void check()
        }
      }
    }
    triggerCheckRef.current = () => { void check() }
    consumeDeferredRecheckRef.current = () => {
      if (recheckPending && aliveRef.current && !settlingRef.current) {
        recheckPending = false
        void check()
      }
    }
    const detachMonitor = attachPluginSurfaceHandoffMonitor({
      expectedWindowLabel,
      isTauri: isTauriRuntime(),
      isWebNativeBridge: Boolean(window.__HIVEN_WEB_NATIVE_BRIDGE__),
      onCheck: () => { void check() },
      isAlive: () => aliveRef.current,
    })
    return () => {
      aliveRef.current = false
      triggerCheckRef.current = null
      consumeDeferredRecheckRef.current = null
      clearRetryTimer()
      detachMonitor()
      const request = pendingRef.current
      if (request) void invoke('plugin_surface_handoff_finish', { id: request.id, accepted: false }).catch(() => undefined)
    }
  }, [baseTarget, clearPending, page, stageRequest, flushDraftReport, clearRetryTimer])

  const targetSource = target?.source
  const targetPluginId = target?.pluginId
  const targetSurfaceId = target?.surfaceId

  useEffect(() => {
    if (!targetSource || !targetPluginId || !targetSurfaceId) return
    const identity = { source: targetSource, pluginId: targetPluginId, surfaceId: targetSurfaceId }
    const instanceId = pluginSurfaceInstanceId(identity)
    upsertSurfaceInstance({
      id: instanceId,
      kind: 'plugin-surface',
      windowLabel: pluginSurfaceWindowLabel(identity),
      title: title || targetSurfaceId,
      pluginId: targetPluginId,
      surfaceId: targetSurfaceId,
      state: 'visible',
      canReceiveText: true,
      canProvideText: true,
      canAttachToEditor: true,
    })
    const onPageHide = () => markSurfaceInstanceState(instanceId, 'destroyed')
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      markSurfaceInstanceState(instanceId, 'hidden')
    }
  }, [targetSource, targetPluginId, targetSurfaceId, title])

  const isImeComposingRef = useRef(false)

  useEffect(() => {
    const onCompositionStart = () => { startImeComposition(isImeComposingRef) }
    const onCompositionEnd = () => { finishImeComposition(isImeComposingRef) }
    document.addEventListener('compositionstart', onCompositionStart)
    document.addEventListener('compositionend', onCompositionEnd)
    return () => {
      document.removeEventListener('compositionstart', onCompositionStart)
      document.removeEventListener('compositionend', onCompositionEnd)
    }
  }, [])

  // The window body holds exactly one visible surface: it is the shell.
  useEffect(() => bodyRef.current ? keepStickyFieldFocus(bodyRef.current, body => body) : undefined, [targetReady, target])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.body.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return
      // A settings overlay, alertdialog, menu, value-chip or Monaco find widget owns Escape before the window hides.
      if (hasOpenHostOverlay(event) || isShortcutRecordingLeaseActive()) return
      if (isImeComposingRef.current || event.isComposing || (event as unknown as { keyCode: number }).keyCode === 229) return
      if (consumeLocalEscapeLayer(event, bodyRef.current)) return
      event.preventDefault()
      event.stopPropagation()
      void back()
    }
    // Plugin editors and dialogs handle Escape first; this is only the window fallback.
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [back])

  const command = page && targetReady && target
    ? pluginRegistry.getPluginDefinition(target.pluginId, target.source)?.ui?.surfaces?.find((item) => item.id === target.surfaceId)?.shell?.mode === 'command'
    : false
  const { fit, frameStyle } = usePluginPageFit(frameRef, command, staged ?? active)
  useLayoutEffect(() => { fitRef.current = fit }, [fit])
  usePluginPageExpiry(page && baseTarget ? pluginSurfaceInstanceId(baseTarget) : null, () => setKept(false), resetPage)
  const lift = useLiftOnKeep(frameRef)
  useReportFirstFrame()

  if (!targetReady) {
    return null
  }

  if (!target) {
    return <WindowMessage title={t('invalidTarget')} />
  }

  return (
    <div className="flux-spatial-shell plugin-surface-window-shell" data-theme={theme} data-page={page || undefined} data-page-fit={command || undefined} style={{ fontSize }}>
      <div ref={frameRef} className="plugin-surface-window-frame" style={frameStyle}>
        <div ref={bodyRef} className="plugin-surface-window-body">
          {[active, staged].filter((entry): entry is Entry => Boolean(entry)).map((entry) => (
            <div key={`${entry.id}:${entry.mount ?? 0}`} className="plugin-surface-window-entry" style={{ height: '100%', display: staged && entry !== staged ? 'none' : undefined }}>
              <DraftReportingSurface
                entry={entry}
                locale={locale}
                suspended={Boolean(staged)}
                onHandoffReady={entry === staged ? (ok) => { void ready(entry, ok) } : undefined}
                showBack={page && !kept}
                onKept={() => { setKept(true); if (page) lift() }}
                onBack={() => { void back() }}
                onClose={() => { void hide() }}
                reportDraft={reportDraft}
              />
            </div>
          ))}
        </div>
      </div>
      {!command && <WindowResizeHandles inset={page ? 8 : 0} minWidth={page ? 728 : 420} minHeight={page ? 318 : 300} />}
      <ConfirmDialog
        open={Boolean(pending && active && !staged)}
        title={translate(locale, 'palette.surfaceWindowReplaceTitle')}
        message={translate(locale, 'palette.surfaceWindowReplaceMessage')}
        confirmLabel={translate(locale, 'palette.surfaceDiscardConfirm')}
        cancelLabel={translate(locale, 'palette.surfaceDiscardCancel')}
        defaultFocus="cancel"
        onConfirm={() => { if (pending && pendingRef.current === pending) stageRequest(pending) }}
        onCancel={() => { void rejectPending().catch(() => undefined) }}
      />
      <PluginSettingsDialog />
    </div>
  )
}

function DraftReportingSurface({ entry, reportDraft, showBack, ...props }: {
  entry: WindowEntry
  reportDraft: (entry: WindowEntry, dirty: boolean, owner: PluginSurfaceLeaveOwner) => void
  locale: 'zh' | 'en'
  suspended: boolean
  onHandoffReady?: (ready: boolean) => void
  showBack: boolean
  onKept: () => void
  onBack: () => void
  onClose: () => void
}) {
  // Stable callback prevents ordinary parent rerenders from masquerading as owner cleanup.
  const onUnsavedChangesChange = useCallback((dirty: boolean, owner: PluginSurfaceLeaveOwner) => {
    reportDraft(entry, dirty, owner)
  }, [entry, reportDraft])
  const icon = usePluginSurfaceIcon(entry.target)
  const title = usePluginSurfaceTitle(entry.target, props.locale)
  return <SurfaceShell title={title} icon={icon} standalone onBack={showBack ? props.onBack : undefined} onClose={props.onClose}><PluginSurfaceRenderer {...props} target={entry.target} presentation="plugin-surface-window"
    contextSurfaceId="plugin-surface-window" onUnsavedChangesChange={onUnsavedChangesChange} /></SurfaceShell>
}

function parseTargetFromUrl(): PluginSurfaceOpenTarget | null {
  const params = new URLSearchParams(window.location.search)
  const source = params.get('source')
  const pluginId = params.get('pluginId')
  const surfaceId = params.get('surfaceId')
  if (!isPluginSettingsSource(source) || !pluginId || !surfaceId) return null
  return { source, pluginId, surfaceId }
}

function isPluginSettingsSource(value: string | null): value is PluginSettingsSource {
  return value === 'builtin' || value === 'installed' || value === 'dev'
}

function isTauriRuntime(): boolean {
  return hasTauriBridge()
}

async function hideCurrentWindow(target?: PluginSurfaceOpenTarget | null): Promise<void> {
  if (isTauriRuntime()) {
    if (target) {
      await hidePluginSurfaceWindow(target).catch(() => undefined)
      return
    }
    await hideCurrentPluginSurfaceWindow().catch(() => undefined)
    return
  }
  window.close()
}

function WindowMessage({ title, message }: { title: string; message?: string }) {
  const t = useT('workspace')
  return (
    <div className="flux-spatial-shell plugin-surface-window-shell">
      <div className="plugin-surface-window-frame">
        <div className="plugin-surface-window-titlebar" data-tauri-drag-region>
          <div className="plugin-surface-window-title" data-tauri-drag-region>{title}</div>
          <button className="plugin-surface-window-close" type="button" aria-label={t('close')} title={t('close')} onClick={() => { void hideCurrentWindow() }}><X size={14} /></button>
        </div>
        <div className="plugin-surface-window-message">
          <div>{title}</div>
          {message && <small>{message}</small>}
        </div>
      </div>
    </div>
  )
}
