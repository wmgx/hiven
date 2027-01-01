import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppStore, type PluginSurfaceOpenTarget } from '../../store'
import { t, type Locale } from '../../i18n'
import { makePluginT } from '../../i18n/pluginI18nRegistry'
import { pluginRegistry, usePluginRegistryVersion } from '../../workspace/pluginRegistry'
import { resolvePluginSettings, usePluginSettingsStore, type PluginSettingsDialogTarget } from '../../workspace/pluginSettingsStore'
import { getPluginPermissionSnapshot, missingPluginPermissions, usePluginPermissionStore } from '../../workspace/pluginPermissions'
import { restartPluginBackground } from '../../workspace/pluginBackgroundManager'
import { createPluginPrivateStorage } from '../../workspace/pluginStorage'
import { createPluginClipboard } from '../../workspace/pluginClipboard'
import { showToast, dismissToast } from '../../workspace/toast'
import { useSurfaceFeedback } from './SurfaceFeedback'
import { hostNotify } from '../../workspace/notify'
import { useAiSendGate } from './useAiSendGate'
import { useOutputActionsComponent } from './OutputActions'
import { createPluginTelemetry } from '../../workspace/telemetry/track'
import { createPluginPaste } from '../../workspace/pluginPaste'
import { createPluginImageAnalysis } from '../../workspace/pluginImageAnalysis'
import { captureLauncherPasteOwner, combinePasteRecoveryOwners, createPasteRecoveryScope, isPasteRecoveryTemporaryHidden, observePasteRecoveryFocus } from '../../workspace/pasteRecovery'
import { createPluginNetwork } from '../../workspace/pluginNetwork'
import { createPluginAi } from '../../workspace/ai/runtime'
import { createPluginShell } from '../../workspace/pluginShell'
import { isCurrentBundledDefinition } from '../../workspace/bundledPluginIdentity'
import { createPluginSurfaceTextSaver } from '../../workspace/pluginSurfaceTextSave'
import { acquireLauncherNativeDialogFocus } from '../../workspace/launcherBlurGuard'
import { useResolvedTheme } from '../useResolvedTheme'
import { ensurePluginRuntimeReady } from '../../workspace/pluginRuntimeBootstrap'
import type {
  PluginDefinition,
  PluginObjectBlockInput,
  PluginSurfaceHostApi,
  PluginUiSurfaceContribution,
} from '../../workspace/pluginTypes'
import { createPluginSurfaceObjectBlock } from './pluginSurfaceObjectBlock'
import { clearPendingObjectBlock, setPendingObjectBlock } from '../../launcher/clipboard/pendingObjectBlock'
import { requestLauncherObjectHandoff, showLauncherAfterObjectHandoff } from '../../launcher/clipboard/launcherObjectHandoff'
import { hasTauriBridge, isNativeDesktopRuntime } from '../../utils/runtimeEnv'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { PluginOwnWindowShortcut } from './PluginOwnWindowShortcut'
import { usePluginOwnWindow } from './usePluginOwnWindow'
import { opensAsPageWindow } from '../../workspace/pluginPageWindow'
import { LAUNCHER_WINDOW_LABEL } from '../../workspace/windowManager/windowLabels'
import { pluginSurfaceInstanceId } from '../../workspace/pluginSurfaceWindows'
import { PluginAppSettingsDialog } from './PluginAppSettingsDialog'

import {
  createSurfaceRuntime,
  settingsInterrupted,
  type AppSettingsSession,
  type PluginSurfaceRendererState,
  type ResolvedPluginSurface,
} from './surfaceRuntime'
import {
  PluginSurfaceCommitted,
  PluginSurfaceErrorBoundary,
  PluginSurfaceMessage,
  PluginSurfacePermissionGate,
} from './PluginSurfaceGuards'

export { PluginSurfacePermissionGate }

function PluginSurfaceRuntimeBinder({
  host,
  bindOutput,
  openAiSettings,
  runtime,
}: {
  host: PluginSurfaceHostApi
  bindOutput: (host: PluginSurfaceHostApi) => void
  openAiSettings: () => void
  runtime: ReturnType<typeof createSurfaceRuntime>
}) {
  useLayoutEffect(() => {
    bindOutput(host)
    runtime.setOpenAiSettings(openAiSettings)
  })
  return null
}

/** Internal renderer identity, revoked on replacement, unload, or lifetime expiry. */
export type PluginSurfaceLeaveOwner = { isCurrent: () => boolean; interruptPending?: () => void }
export type PluginSurfaceLeaveActions = { back: () => void; close: () => void }

export type PluginSurfaceRendererProps = {
  target: PluginSurfaceOpenTarget
  locale: Locale
  presentation: 'global-launcher' | 'plugin-surface-window' | 'editor-panel'
  contextSurfaceId: string
  onBack: () => void
  onClose: () => void
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean, owner: PluginSurfaceLeaveOwner, actions: PluginSurfaceLeaveActions) => void
  onRequestLeave?: (action: 'back' | 'close', owner: PluginSurfaceLeaveOwner, actions: PluginSurfaceLeaveActions) => void
  suspended?: boolean
  onHandoffReady?: (ready: boolean) => void
  onKept?: () => void
}

export function PluginSurfaceRenderer({
  target,
  locale,
  presentation,
  contextSurfaceId,
  onBack,
  onClose,
  onUnsavedChangesChange,
  onRequestLeave,
  suspended = false,
  onHandoffReady,
  onKept,
}: PluginSurfaceRendererProps) {
  const surfaceFeedback = useSurfaceFeedback()
  const clearSurfaceFeedback = surfaceFeedback.clear
  const suspensionOwner = useMemo(() => { void suspended; return {} }, [suspended])
  const [runtime] = useState(() => createSurfaceRuntime(target, locale, suspended, suspensionOwner))
  const { isKept, onHidden: releaseKept, keep } = usePluginOwnWindow({ presentation, onKept })
  const pluginRegistryVersion = usePluginRegistryVersion()
  const permissionVersion = usePluginPermissionStore((s) => s.version)
  const rawAppearance = useAppStore((s) => s.settings)
  const resolvedTheme = useResolvedTheme()
  const appearance = useMemo(() => ({ ...rawAppearance, theme: resolvedTheme }), [rawAppearance, resolvedTheme])
  const launcherSessionId = useAppStore((s) => presentation === 'global-launcher' ? s.globalLauncherSessionId : undefined)
  const grantPluginPermissions = usePluginPermissionStore((s) => s.grantPermissions)
  const openSettingsDialog = usePluginSettingsStore((s) => s.openSettingsDialog)
  const launcherSettingsTarget = usePluginSettingsStore((s) => presentation === 'global-launcher' ? s.settingsDialogTarget : null)
  // Settings dialogs can overlay a mounted surface. Observe just its record so
  // saving applies immediately without remounting or discarding its local input.
  usePluginSettingsStore((s) => s.pluginSettings[target.source][target.pluginId])
  const crashedRef = useRef(false)
  const [surfaceState, setSurfaceState] = useState<PluginSurfaceRendererState>({ status: 'loading-runtime' })
  const surfacePermissions = 'permissions' in surfaceState ? surfaceState.permissions : undefined
  const imageAnalysis = useMemo(
    () => (surfacePermissions ? createPluginImageAnalysis(surfacePermissions) : undefined),
    [surfacePermissions],
  )
  const leaveOwner = useMemo<PluginSurfaceLeaveOwner>(() => {
    const lifetime = pluginRegistry.getPluginLifetime(target.pluginId, target.source)
    const owner: PluginSurfaceLeaveOwner = {
      isCurrent: () => runtime.isReadyLiveFor(target, surfaceState, suspensionOwner, lifetime, false),
      interruptPending: () => {
        if (!owner.isCurrent()) return
        // A plugin may revoke its work, but cannot veto the host's navigation.
        runtime.notifyLeaveListeners()
        runtime.runInterruptSettings()
        refreshPasteOwner((version) => version + 1)
      },
    }
    return owner
  }, [runtime, target, surfaceState, suspensionOwner])
  const subscribeLeaveIntent = useCallback((listener: () => void) => {
    if (!leaveOwner.isCurrent()) return () => {}
    runtime.addLeaveListener(listener)
    return () => { runtime.removeLeaveListener(listener) }
  }, [leaveOwner, runtime])
  useLayoutEffect(() => () => runtime.clearLeaveListeners(), [runtime, target, surfaceState, suspensionOwner])
  const leaveActions = useMemo<PluginSurfaceLeaveActions>(() => ({ back: onBack, close: onClose }), [onBack, onClose])
  const unsavedChangesRef = useRef<{ surfaceState: PluginSurfaceRendererState; dirty: boolean } | null>(null)
  const setUnsavedChanges = useCallback((hasUnsavedChanges: boolean) => {
    if (runtime.isStillOwned(target, surfaceState)) unsavedChangesRef.current = { surfaceState, dirty: hasUnsavedChanges }
    if (!leaveOwner.isCurrent()) return
    onUnsavedChangesChange?.(hasUnsavedChanges, leaveOwner, leaveActions)
  }, [runtime, target, surfaceState, leaveActions, leaveOwner, onUnsavedChangesChange])
  const pasteScope = useMemo(() => {
    void target
    void surfaceState
    void suspended
    return createPasteRecoveryScope()
  }, [target, surfaceState, suspended])
  const preparationScopeRef = useRef<ReturnType<typeof createPasteRecoveryScope> | null>(null)
  const [pasteOwnerVersion, refreshPasteOwner] = useState(0)
  const exportSessionRef = useRef(0)
  const textSaverRef = useRef(createPluginSurfaceTextSaver())
  const handoffRef = useRef<{ controller: AbortController; promise: Promise<boolean> } | null>(null)
  const deliveredHandoffRef = useRef<{ owner: PluginSurfaceRendererState; input: string; block: ReturnType<typeof createPluginSurfaceObjectBlock> } | null>(null)
  const [appSettingsSession, setAppSettingsSession] = useState<AppSettingsSession | null>(null)
  const finishAppSettings = useCallback((session: AppSettingsSession | null, completed = false) => {
    if (!session || runtime.getSession() !== session) return
    runtime.setSession(null)
    if (runtime.isMounted()) setAppSettingsSession(null)
    if (completed) session.resolve()
    else session.reject(settingsInterrupted())
  }, [runtime])

  const closeOwnedSettings = useCallback(() => {
    const ownedTarget = runtime.getOwnedSettingsTarget()
    runtime.setOwnedSettingsTarget(null)
    const store = usePluginSettingsStore.getState()
    // An unrelated opener may already have replaced this surface's dialog.
    if (ownedTarget && store.settingsDialogTarget === ownedTarget) store.closeSettingsDialog()
  }, [runtime])
  const interruptSettings = useCallback(() => {
    clearSurfaceFeedback()
    pasteScope.invalidate()
    // A closed/replaced surface cannot resume an old native save dialog after reopening.
    exportSessionRef.current += 1
    handoffRef.current?.controller.abort()
    handoffRef.current = null
    deliveredHandoffRef.current = null
    closeOwnedSettings()
    finishAppSettings(runtime.getSession())
  }, [closeOwnedSettings, finishAppSettings, pasteScope, clearSurfaceFeedback, runtime])

  useLayoutEffect(() => {
    runtime.syncRender({
      suspensionOwner,
      suspended,
      target,
      surfaceState,
      locale,
      interruptSettings,
    })
  }, [runtime, suspensionOwner, suspended, target, surfaceState, locale, interruptSettings])

  useLayoutEffect(() => {
    // Revoke synchronously on registry/permission changes, before React can
    // commit a replacement renderer while native delivery is still pending.
    const stopRegistry = pluginRegistry.subscribe(() => pasteScope.invalidate())
    const stopPermissions = usePluginPermissionStore.subscribe(() => pasteScope.invalidate())
    return () => { stopRegistry(); stopPermissions() }
  }, [pasteScope])

  useLayoutEffect(() => {
    runtime.setMounted(true)
    return () => {
      runtime.setMounted(false)
      preparationScopeRef.current?.invalidate()
      runtime.runInterruptSettings()
    }
  }, [runtime])
  useLayoutEffect(() => () => preparationScopeRef.current?.invalidate(), [target])
  // The renderer owns cleanup; retained plugin setters cannot clear a newer owner.
  useLayoutEffect(() => () => onUnsavedChangesChange?.(false, leaveOwner, leaveActions), [leaveActions, leaveOwner, onUnsavedChangesChange])
  // Edits reported while the page was still suspended (staged for a handoff) belong to its next owner.
  useLayoutEffect(() => {
    const reported = unsavedChangesRef.current
    if (reported?.dirty && reported.surfaceState === surfaceState && leaveOwner.isCurrent()) {
      onUnsavedChangesChange?.(true, leaveOwner, leaveActions)
    }
  }, [surfaceState, leaveActions, leaveOwner, onUnsavedChangesChange])

  // External tool shortcuts replace target without resetting the launcher session.
  useLayoutEffect(() => () => interruptSettings(), [target, surfaceState, interruptSettings])

  useEffect(() => {
    runtime.setHidden(false)
    let visibilityRevoked = false
    const interrupt = () => {
      if (!isPasteRecoveryTemporaryHidden()) {
        preparationScopeRef.current?.invalidate()
        interruptSettings()
      }
    }
    const pageHide = () => { preparationScopeRef.current?.invalidate(); interruptSettings() }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (!isPasteRecoveryTemporaryHidden()) {
          visibilityRevoked = true
          interrupt()
        }
      } else if (visibilityRevoked) {
        visibilityRevoked = false
        refreshPasteOwner((version) => version + 1)
      }
    }
    window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', onVisibilityChange)
    let disposed = false
    let unlisten: (() => void) | undefined
    let unlistenFocus: (() => void) | undefined
    // Native independent windows can hide without unmounting or a DOM visibility event.
    // Only their existing registry lifecycle is observed; blur during OAuth is not hide.
    if (presentation === 'plugin-surface-window' && hasTauriBridge()) {
      void getCurrentWindow().onFocusChanged(({ payload }) => {
        if (!disposed) observePasteRecoveryFocus(payload)
      }).then((stop) => {
        if (disposed) stop()
        else unlistenFocus = stop
      }).catch((error) => console.warn('[hiven] Could not observe plugin paste focus:', error))
      const id = pluginSurfaceInstanceId(target)
      type Mutation = { type?: string; id?: string; state?: string; surface?: { id?: string; state?: string } }
      void import('@tauri-apps/api/event').then(({ listen }) => listen<Mutation>('hiven://surface-registry-sync', ({ payload }) => {
        if (disposed || runtime.getTarget() !== target || !payload) return
        const matches = payload.type === 'upsert' ? payload.surface?.id === id : payload.id === id
        if (!matches) return
        const state = payload.type === 'upsert' ? payload.surface?.state : payload.state
        if (state === 'visible') {
          preparationScopeRef.current?.invalidate()
          pasteScope.invalidate()
          runtime.setHidden(false)
          refreshPasteOwner((version) => version + 1)
        }
        if (state === 'hidden' || state === 'destroyed' || payload.type === 'remove') {
          if (state === 'hidden' && isPasteRecoveryTemporaryHidden()) return
          releaseKept()
          runtime.setHidden(true)
          preparationScopeRef.current?.invalidate()
          interruptSettings()
        }
      })).then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      }).catch((error) => console.warn('[hiven] Could not observe plugin settings window lifecycle:', error))
    }
    return () => {
      disposed = true
      unlisten?.()
      unlistenFocus?.()
      window.removeEventListener('pagehide', pageHide)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [runtime, target, presentation, interruptSettings, pasteScope, releaseKept])

  useEffect(() => {
    let disposed = false
    const preparationScope = createPasteRecoveryScope()
    preparationScopeRef.current = preparationScope
    const launcherOwner = presentation === 'global-launcher' ? captureLauncherPasteOwner() : undefined
    const preparationOwner = combinePasteRecoveryOwners(launcherOwner, preparationScope.capture(() => !disposed && runtime.isMounted() && runtime.getTarget() === target))
    let stopRegistry: (() => void) | undefined
    let stopPermissions: (() => void) | undefined

    async function openSurface() {
      setSurfaceState({ status: 'loading-runtime' })

      try {
        await ensurePluginRuntimeReady(target.source)
        if (disposed) return
        stopRegistry = pluginRegistry.subscribe(() => preparationScope.invalidate())
        stopPermissions = usePluginPermissionStore.subscribe(() => preparationScope.invalidate())

        const definition = pluginRegistry.getPluginDefinition(target.pluginId, target.source) as PluginDefinition<unknown> | undefined
        const surface = definition?.ui?.surfaces?.find((item) => item.id === target.surfaceId) as PluginUiSurfaceContribution<unknown> | undefined
        if (!definition || !surface) {
          setSurfaceState({ status: 'surface-not-found', message: `${target.pluginId}:${target.surfaceId}` })
          return
        }

        const requestedPermissions = pluginRegistry.getPluginPermissions(target.pluginId, target.source)
        const permissions = getPluginPermissionSnapshot(target.source, target.pluginId, requestedPermissions)
        const missingPermissions = missingPluginPermissions(permissions, requestedPermissions)
        const resolved: ResolvedPluginSurface = {
          target,
          definition,
          surface,
          permissions,
          ai: createPluginAi(target.pluginId, target.source, permissions),
          missingPermissions,
        }

        if (missingPermissions.length > 0) {
          setSurfaceState({ status: 'permission-gate', ...resolved })
          return
        }

        setSurfaceState({ status: 'before-open', ...resolved })

        const settingsContribution = definition.settings
        const settings = settingsContribution ? resolvePluginSettings(target.source, target.pluginId, settingsContribution).value : {}
        const storage = createPluginPrivateStorage(target.source, target.pluginId, permissions, {
          // Preparation has no presented surface owner for an interactive save.
          capture: () => () => false,
        })
        const currentLocale = runtime.getLocale()
        const pluginT = makePluginT(target.pluginId, currentLocale)

        await surface.beforeOpen?.({
          pluginId: target.pluginId,
          surfaceId: target.surfaceId,
          source: target.source,
          locale: currentLocale,
          t: pluginT,
          settings,
          permissions,
          initialText: target.initialText,
          storage,
          clipboard: createPluginClipboard(target.pluginId, permissions, storage),
          paste: createPluginPaste(permissions, storage, {
            ownerSource: {
              capture: () => {
                if (presentation === 'global-launcher' && !launcherOwner) return undefined
                return preparationOwner
              },
            },
          }),
          network: createPluginNetwork(permissions),
          shell: createPluginShell(permissions),
          ai: resolved.ai,
        })

        preparationScope.invalidate()
        if (!disposed) {
          setSurfaceState({ status: 'ready', ...resolved })
        }
      } catch (error) {
        preparationScope.invalidate()
        console.error(`[hiven] Plugin surface failed to open (${target.pluginId}):`, error)
        if (!disposed) {
          setSurfaceState({
            status: 'error',
            title: t(runtime.getLocale(), 'palette.surfaceOpenFailed'),
            message: '',
          })
        }
      }
    }

    void openSurface()

    return () => { disposed = true; preparationScope.invalidate(); stopRegistry?.(); stopPermissions?.() }
  }, [target, pluginRegistryVersion, permissionVersion, presentation, runtime])

  const deliveryFeedbackOwner = useMemo<NonNullable<PluginSurfaceHostApi['deliveryFeedbackOwner']>>(() => {
    void pasteOwnerVersion
    void appSettingsSession
    void launcherSettingsTarget
    void launcherSessionId
    const lifetime = pluginRegistry.getPluginLifetime(target.pluginId, target.source)
    const surfaceOwner = pasteScope.capture(() => runtime.isReadyLiveFor(target, surfaceState, suspensionOwner, lifetime, true))
    const launcherOwner = presentation === 'global-launcher' ? captureLauncherPasteOwner({ complete: false }) : undefined
    const owner = combinePasteRecoveryOwners(surfaceOwner, launcherOwner)
    return {
      isCurrent: () => owner.isCurrent() && (presentation !== 'global-launcher' || launcherOwner !== undefined),
      subscribeInvalidation: owner.subscribeInvalidation,
    }
  }, [runtime, target, surfaceState, suspensionOwner, pasteScope, presentation, pasteOwnerVersion, appSettingsSession, launcherSettingsTarget, launcherSessionId])

  // Stable within the presented owner, including ordinary theme/status rerenders.
  // Retained callbacks never capture a replacement generation at invocation time.
  const saveText = useMemo<NonNullable<PluginSurfaceHostApi['saveText']>>(() => {
    void pasteOwnerVersion
    void appSettingsSession
    void launcherSettingsTarget
    void launcherSessionId
    const lifetime = pluginRegistry.getPluginLifetime(target.pluginId, target.source)
    const surfaceOwner = pasteScope.capture(() => runtime.isSaveTextLiveFor(target, surfaceState, suspensionOwner, lifetime))
    const launcherOwner = presentation === 'global-launcher' ? captureLauncherPasteOwner({ complete: false }) : undefined
    const owner = combinePasteRecoveryOwners(surfaceOwner, launcherOwner)
    const originalLauncher = useAppStore.getState()
    const isCurrentLauncherLifetime = () => {
      const current = useAppStore.getState()
      return current.globalLauncherOpen && current.globalLauncherSessionId === originalLauncher.globalLauncherSessionId
    }
    return (snapshot, options) => textSaverRef.current(snapshot, options, {
      owner: {
        ...owner,
        isCurrent: () => owner.isCurrent() && (presentation !== 'global-launcher' || launcherOwner !== undefined),
      },
      dialogTitle: t(runtime.getLocale(), 'palette.surfaceTextSaveDialogTitle'),
      acquireFocusLease: () => presentation === 'global-launcher'
        ? acquireLauncherNativeDialogFocus(isCurrentLauncherLifetime) : () => {},
    })
  }, [runtime, target, surfaceState, suspensionOwner, pasteScope, presentation, pasteOwnerVersion, appSettingsSession, launcherSettingsTarget, launcherSessionId])

  useEffect(() => {
    if (surfaceState.status === 'error' || surfaceState.status === 'surface-not-found' || surfaceState.status === 'permission-gate') onHandoffReady?.(false)
  }, [surfaceState, target, onHandoffReady])

  const outputActions = useOutputActionsComponent()
  const isGateCurrent = useCallback(() => runtime.isGateCurrent(), [runtime])
  const openAiSettingsViaRuntime = useCallback(() => {
    runtime.openAiSettings()
  }, [runtime])
  const aiSendGate = useAiSendGate({
    pluginId: target.pluginId,
    ai: 'ai' in surfaceState ? surfaceState.ai : undefined,
    isCurrent: isGateCurrent,
    openAiSettings: openAiSettingsViaRuntime,
  })
  const pluginTelemetry = useMemo(() => createPluginTelemetry(target.pluginId), [target.pluginId])
  const memoizedHostStorage = useMemo(() => {
    if (!surfacePermissions) return null
    const storageLifetime = pluginRegistry.getPluginLifetime(target.pluginId, target.source)
    return createPluginPrivateStorage(target.source, target.pluginId, surfacePermissions, {
      capture: () => {
        const exportSession = exportSessionRef.current
        return () => runtime.isLiveFor(target, surfaceState, suspensionOwner, storageLifetime) && exportSessionRef.current === exportSession
      },
    })
  }, [runtime, target, surfaceState, suspensionOwner, surfacePermissions])

  if (surfaceState.status === 'loading-runtime' || ('target' in surfaceState && surfaceState.target !== target)) {
    return <PluginSurfaceMessage title={t(locale, 'palette.surfaceLoading')} />
  }
  if (surfaceState.status === 'error') {
    return <PluginSurfaceMessage title={surfaceState.title} message={surfaceState.message} variant="error" onBack={onBack} backLabel={t(locale, 'palette.back')} />
  }
  if (surfaceState.status === 'surface-not-found') {
    return <PluginSurfaceMessage title={t(locale, 'palette.surfaceNotFound')} message={surfaceState.message} variant="error" onBack={onBack} backLabel={t(locale, 'palette.back')} />
  }
  if (surfaceState.status === 'before-open') {
    return <PluginSurfaceMessage title={t(locale, 'palette.surfaceOpening')} />
  }

  const settingsContribution = surfaceState.definition.settings
  const settings = settingsContribution ? resolvePluginSettings(target.source, target.pluginId, settingsContribution).value : {}
  const pluginT = makePluginT(target.pluginId, locale)
  const SurfaceComponent = surfaceState.surface.component
  const lifetime = pluginRegistry.getPluginLifetime(target.pluginId, target.source)
  const isCurrentSurface = () => runtime.isLiveFor(target, surfaceState, suspensionOwner, lifetime)
  // Bind this host object now. A retained callback from before hide/reopen must
  // not capture the replacement generation when it eventually calls paste.
  const surfaceOwner = pasteScope.capture(
    () => isCurrentSurface(),
    presentation === 'plugin-surface-window' ? () => { runtime.setHidden(true) } : undefined,
  )
  const launcherPasteOwner = presentation === 'global-launcher' ? captureLauncherPasteOwner({ complete: false }) : undefined
  const pasteOwner = combinePasteRecoveryOwners(launcherPasteOwner, surfaceOwner)
  const hostStorage = memoizedHostStorage ?? createPluginPrivateStorage(target.source, target.pluginId, surfaceState.permissions)
  const leaveSurface = (action: () => void) => {
    if (!isCurrentSurface()) return
    interruptSettings()
    action()
  }
  const requestLeave = (action: 'back' | 'close') => {
    if (!isCurrentSurface()) return
    // Keep this renderer intact until the Launcher decides whether to leave.
    if (onRequestLeave) onRequestLeave(action, leaveOwner, leaveActions)
    else leaveSurface(action === 'back' ? onBack : onClose)
  }

  const openAppSettings = ({ section }: { section: 'ai' }): Promise<void> => {
    if (section !== 'ai' || !isCurrentSurface() || document.visibilityState === 'hidden') return Promise.reject(settingsInterrupted())
    const existingSession = runtime.getSession()
    if (existingSession) return existingSession.promise
    pasteScope.invalidate()
    closeOwnedSettings()
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
    const session: AppSettingsSession = { target, owner: surfaceState, promise, resolve, reject }
    runtime.setSession(session)
    setAppSettingsSession(session)
    return promise
  }
  const openAiSettingsHandler = () => { void openAppSettings({ section: 'ai' }).catch(() => {}) }
  const boundHost: PluginSurfaceHostApi = {
    OutputActions: outputActions.OutputActions,
    openHistoryTextInQuickEditor: target.pluginId === 'clipboard-history' && isCurrentBundledDefinition(target.pluginId, target.source, surfaceState.definition) ? async (snapshot, options) => {
      const owner = deliveryFeedbackOwner
      if (!owner.isCurrent() || options?.signal?.aborted) return false
      try {
        const { overwriteQuickEditorText } = await import('../../workspace/quickEditor/quickEditorRequests')
        if (!owner.isCurrent() || options?.signal?.aborted) return false
        await overwriteQuickEditorText(snapshot, { source: 'history-item' }, {
          signal: options?.signal,
          isCurrent: owner.isCurrent,
          onCommit: options?.commit,
        })
        return true
      } catch (error) {
        console.warn('[hiven] Failed to open History text in Quick Editor:', error)
        return false
      }
    } : undefined,
    deliveryFeedbackOwner,
    close: () => requestLeave('close'),
    complete: () => {
      const shouldHideStandalone =
        presentation === 'plugin-surface-window' && !isKept()
      if ((presentation === 'global-launcher' || shouldHideStandalone) && surfaceOwner.isCurrent()) {
        leaveSurface(onClose)
      }
    },
    requestBack: () => requestLeave('back'),
    setUnsavedChanges: onUnsavedChangesChange ? setUnsavedChanges : undefined,
    subscribeLeaveIntent: onUnsavedChangesChange ? subscribeLeaveIntent : undefined,
    openSettings: (options) => {
      if (!isCurrentSurface()) return
      interruptSettings()
      refreshPasteOwner((version) => version + 1)
      const settingsTarget: NonNullable<PluginSettingsDialogTarget> = {
        pluginId: target.pluginId,
        source: target.source,
        presentation: presentation === 'editor-panel' || (presentation === 'global-launcher' && options?.preserveSurface === true) ? 'dialog' : presentation,
        context: { surfaceId: contextSurfaceId as never },
      }
      if (settingsTarget.presentation === 'dialog') runtime.setOwnedSettingsTarget(settingsTarget)
      openSettingsDialog(settingsTarget)
    },
    openAppSettings,
    detachToWindow: () => keepInOwnWindow(),
    showMessage: (message, level) => {
      if (!surfaceOwner.isCurrent() || (presentation === 'global-launcher' && launcherPasteOwner?.isCurrent() !== true)) return
      void surfaceFeedback.notify({ message, level: level === 'warning' ? 'info' : level ?? 'info' })
    },
    showToast: (message, level, options) => {
      if (!surfaceOwner.isCurrent() || (presentation === 'global-launcher' && launcherPasteOwner?.isCurrent() !== true)) return ''
      return showToast(message, level, options)
    },
    dismissToast,
    // Only a current surface may notify; this is a user-action gate, not delivery ownership.
    notify: {
      toast: (notice) => surfaceOwner.isCurrent() ? surfaceFeedback.notify({ ...notice,
        action: notice.action ? { ...notice.action, run: () => { if (surfaceOwner.isCurrent()) return notice.action!.run() } } : undefined,
      }) : Promise.resolve(),
      flash: (notice) => { if (surfaceOwner.isCurrent()) hostNotify.flash(notice) },
      status: (notice) => { if (surfaceOwner.isCurrent()) hostNotify.status(notice) },
      end: hostNotify.end,
    },
    aiSendGate: aiSendGate.gate,
    telemetry: pluginTelemetry,
    saveText,
    returnToLauncherWithObject: (input: PluginObjectBlockInput, options?: { signal?: AbortSignal }) => {
      if (!isCurrentSurface() || options?.signal?.aborted) return Promise.resolve(false)
      if (handoffRef.current) return handoffRef.current.promise
      const inputKey = JSON.stringify(input)
      const delivered = deliveredHandoffRef.current?.owner === surfaceState && deliveredHandoffRef.current.input === inputKey
        ? deliveredHandoffRef.current : null
      interruptSettings()
      const block = delivered?.block ?? createPluginSurfaceObjectBlock(input)
      // Handoff revokes pending output attempts, but a rejected handoff
      // leaves this surface usable for a fresh explicit delivery.
      refreshPasteOwner((version) => version + 1)
      const controller = new AbortController()
      const handoff = { controller, promise: Promise.resolve(false) }
      handoffRef.current = handoff
      const abortHandoff = () => {
        controller.abort()
        if (handoffRef.current === handoff) handoffRef.current = null
      }
      options?.signal?.addEventListener('abort', abortHandoff, { once: true })
      handoff.promise = (async () => {
        try {
          const crossWindow = isNativeDesktopRuntime() && getCurrentWindow().label !== LAUNCHER_WINDOW_LABEL
          if (crossWindow) {
            const accepted = await requestLauncherObjectHandoff(block, {
              signal: controller.signal,
              isCurrent: () => isCurrentSurface() && handoffRef.current === handoff,
            })
            if (!accepted) return false
          } else if (!crossWindow) {
            useAppStore.getState().openGlobalLauncherOverlay()
            // Let a previously closed in-app launcher mount its receiver.
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
            if (!isCurrentSurface() || controller.signal.aborted || handoffRef.current !== handoff) return false
            // Only the material hook can confirm synchronous acceptance.
            if (!setPendingObjectBlock(block, { persist: true })) {
              clearPendingObjectBlock(block)
              return false
            }
          }
          if (!isCurrentSurface() || controller.signal.aborted || handoffRef.current !== handoff) return false
          handoffRef.current = null
          runtime.setHidden(true)
          const stillOwned = () => runtime.isStillOwned(target, surfaceState) && !controller.signal.aborted
          // After delivery, native blur-hide is expected. Do not explicitly
          // leave or clear the source draft until visibility is confirmed.
          if (crossWindow && !await showLauncherAfterObjectHandoff(stillOwned)) {
            if (!stillOwned()) return false
            if (presentation === 'plugin-surface-window') {
              try {
                if (!await getCurrentWindow().isVisible()) {
                  const { reshowCurrentPluginWindow } = await import('../../workspace/pluginPageWindow')
                  await reshowCurrentPluginWindow(target)
                }
              } catch (error) {
                console.warn('[hiven] Could not restore the source after launcher show failed:', error)
              }
            }
            if (!stillOwned()) return false
            runtime.setHidden(false)
            deliveredHandoffRef.current = { owner: surfaceState, input: inputKey, block }
            showToast(t(locale, 'palette.surfaceDeliveredLauncherHidden'), 'error')
            return false
          }
          if (!stillOwned()) return false
          useAppStore.getState().clearPluginSurfaceTool()
          useAppStore.setState({ previousLauncherHostSurfaceTarget: null })
          onBack()
          return true
        } catch (error) {
          console.warn('[hiven] Failed to return object to launcher:', error)
          return false
        }
      })().then((accepted) => {
        options?.signal?.removeEventListener('abort', abortHandoff)
        if (handoffRef.current === handoff) {
          handoffRef.current = null
          if (!accepted && isCurrentSurface() && !controller.signal.aborted) {
            showToast(t(locale, 'palette.surfaceReturnLauncherFailed'), 'error')
          }
        }
        return accepted
      })
      return handoff.promise
    },
    storage: hostStorage,
    clipboard: createPluginClipboard(target.pluginId, surfaceState.permissions, hostStorage, {
      source: target.source,
      isCurrent: () => surfaceOwner.isCurrent()
        && (presentation !== 'global-launcher' || launcherPasteOwner?.isCurrent() === true),
    }),
    paste: createPluginPaste(surfaceState.permissions, hostStorage, {
      // The host decides how its own pages close; window options only apply to separate tool windows.
      keepOpen: () => presentation !== 'global-launcher' && (isKept() || (!opensAsPageWindow(target) && surfaceState.surface?.shell?.keepOpenOnPaste !== false)),
      ownerSource: {
        capture: () => {
          if (!surfaceOwner.isCurrent()) return undefined
          if (presentation === 'global-launcher' && !launcherPasteOwner) return undefined
          return pasteOwner
        },
      },
    }),
    imageAnalysis,
    network: createPluginNetwork(surfaceState.permissions),
    shell: createPluginShell(surfaceState.permissions),
    ai: surfaceState.ai,
  }

  const keepInOwnWindow = () => keep({
    isCurrent: isCurrentSurface,
    notify: (key, level) => { void surfaceFeedback.notify({ message: t(locale, key), level }) },
  })

  return (
    <PluginSurfaceErrorBoundary
      pluginId={target.pluginId}
      locale={locale}
      onBack={onBack}
      onError={() => {
        crashedRef.current = true
        interruptSettings()
        setSurfaceState({ status: 'error', title: t(locale, 'palette.surfaceCrashed'), message: '' })
      }}
    >
      {surfaceState.status === 'permission-gate' ? (
        <PluginSurfacePermissionGate
          permissions={surfaceState.missingPermissions}
          locale={locale}
          onBack={onBack}
          onGrant={() => {
            grantPluginPermissions(target.source, target.pluginId, surfaceState.missingPermissions)
            void restartPluginBackground(target.pluginId, target.source)
          }}
        />
      ) : (
        <div style={{ display: 'contents' }} inert={suspended}>
        <PluginSurfaceRuntimeBinder
          host={boundHost}
          bindOutput={outputActions.bind}
          openAiSettings={openAiSettingsHandler}
          runtime={runtime}
        />
        {presentation !== 'editor-panel' && <PluginOwnWindowShortcut disabled={suspended} onKeep={keepInOwnWindow} />}
        <SurfaceComponent
          pluginId={target.pluginId}
          surfaceId={target.surfaceId}
          locale={locale}
          t={pluginT}
          settings={settings}
          appearance={appearance}
          permissions={surfaceState.permissions}
          initialText={target.initialText}
          host={boundHost}
        />
        {onHandoffReady && <PluginSurfaceCommitted onCommit={() => { if (!crashedRef.current && runtime.getSurfaceState() === surfaceState) onHandoffReady(true) }} />}
        </div>
      )}
      {surfaceFeedback.layer}
      {aiSendGate.layer}
      {appSettingsSession && appSettingsSession.target === target && appSettingsSession.owner === surfaceState && (
        <PluginAppSettingsDialog locale={locale} onClose={() => finishAppSettings(appSettingsSession, isCurrentSurface() && document.visibilityState !== 'hidden')} />
      )}
    </PluginSurfaceErrorBoundary>
  )
}
