import { getPluginToolItemKey } from '../../workspace/launcher/identity'
import { prewarmPinyinCache } from '../../workspace/searchRanking'
import { isCurrentBundledDefinition } from '../../workspace/bundledPluginIdentity'
import { CURRENT_MATERIAL_COMPARE_ACTION, createMaterialComparison, type MaterialTextPair } from '../clipboard/currentMaterialCompare'
import { ensurePluginRuntimeReady } from '../../workspace/pluginRuntimeBootstrap'
import { openLauncherHostedPluginSurface } from '../../workspace/pluginSurfaceOpenRequest'
import { collectDynamicItems, collectStaticCandidates, filterAvailableLauncherItems } from '../../workspace/launcher/registry'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../../store'
import { useShallow } from 'zustand/react/shallow'
import { t, pickLocale } from '../../i18n'
import { pluginRegistry, usePluginRegistryVersion } from '../../workspace/pluginRegistry'
import { usePluginSettingsStore } from '../../workspace/pluginSettingsStore'
import { useGlobalLauncherResultFrame } from '../../components/launcher/GlobalLauncherResults'
import { buildGlobalLauncherItems, type GlobalLauncherItem } from '../../components/launcher/GlobalLauncherItems'
import { buildGlobalLauncherPanelStyle } from '../../components/launcher/GlobalLauncherLayout'
import { usePluginPermissionStore } from '../../workspace/pluginPermissions'
import { getPluginSettings, useLauncherSession } from '../../workspace/launcher/useLauncherSession'
import type { SelectableExtraRow } from '../../workspace/launcher/selectionPreserve'
import { useGlobalLauncherSurfaceRegistry } from '../../components/launcher/GlobalLauncherSurfaceRegistry'
import { useAutoCloseStandaloneLauncherOnBackgroundIdle, useCloseStandaloneLauncherOnBlur, useFocusGlobalLauncherSurfaceShell, useGlobalLauncherNativeDrag, useStandaloneLauncherResize } from '../../components/launcher/GlobalLauncherWindowLifecycle'
import { isStandaloneLauncherWindow, useGlobalLauncherCollectInputPreview, useGlobalLauncherFocusSession, useGlobalLauncherHostEscape, useGlobalLauncherImeComposition } from '../../components/launcher/GlobalLauncherHostLifecycle'
import { closeGlobalLauncherWindow } from '../../components/launcher/GlobalLauncherClose'
import { createLauncherSessionRetention } from '../../components/launcher/launcherSessionRetention'
import { getPluginSurfaceDefinition } from '../../components/launcher/GlobalLauncherSelection'
import { useGlobalLauncherSurfaceFrame } from '../../components/launcher/GlobalLauncherSurfaceFrame'
import { readLauncherClipboard } from '../clipboard/readLauncherClipboard'
import { GlobalLauncherPanel } from '../../components/launcher/GlobalLauncherPanel'
import { isSingleTextResult } from '../../components/launcher/isSingleTextResult'
import { useLauncherSurfaceBackgroundIdle } from '../../components/launcher/useLauncherSurfaceBackgroundIdle'
import { WindowResizeHandles } from '../../components/WindowResizeHandles'
import { useGlobalLauncherSelectionController } from '../../components/launcher/useGlobalLauncherSelectionController'
import { useClipboardObjectBlock } from '../clipboard/useClipboardObjectBlock'
import { acquireLauncherNativeDialogFocus } from '../../workspace/launcherBlurGuard'
import { getObjectBlockRecommendationText, type LauncherObjectBlock } from '../clipboard/objectBlock'
import { captureCurrentTextDeliveryScope, createCurrentTextDelivery, isCurrentTextDeliveryAction, type CurrentTextDeliveryAction } from '../clipboard/currentTextDelivery'
import { canExportCurrentText, captureCurrentTextExportScope, createCurrentTextExport, CURRENT_TEXT_EXPORT_ACTION, CURRENT_TEXT_EXPORT_ERROR_KEYS } from '../clipboard/currentTextExport'
import { setPendingObjectBlock, subscribePendingObjectBlock } from '../clipboard/pendingObjectBlock'
import { subscribeLauncherObjectHandoff } from '../clipboard/launcherObjectHandoff'
import { hasTauriBridge, isNativeDesktopRuntime } from '../../utils/runtimeEnv'
import { ACTION_ERROR_KEYS, executeRecommendedAction } from '../clipboard/actionExecutor'
import { OPEN_QUICK_EDITOR, recommendActionsForBlock, type RecommendedAction, type RecommendedOutputTarget } from '../clipboard/actionRecommendation'
import { createPluginClipboard, writeClipboardText } from '../../workspace/pluginClipboard'
import { createGlobalLauncherPluginApi } from '../clipboard/globalLauncherApi'
import { createPluginPaste } from '../../workspace/pluginPaste'
import { cancelPendingPasteRecovery, captureLauncherPasteOwner, isPasteCancelled } from '../../workspace/pasteRecovery'
import { LAUNCHER_NEW_SESSION_EVENT } from '../../workspace/launcherWindowEvents'
import type { PluginPasteResult } from '../../workspace/pluginTypes'
import { createPluginPrivateStorage } from '../../workspace/pluginStorage'
import { imageBlockInput } from '../clipboard/imageBlockInput'
import type { PluginSettingsSource } from '../../workspace/pluginSettingsStore'
import { invalidateCurrentLauncherWindowResize, resizeCurrentLauncherWindowFromSouthEast, restoreLauncherInputSource, startCurrentLauncherWindowResize, type LauncherWindowResizeDirection } from '../../workspace/windowManager/launcherWindow'
import { getHostSurfaceShell } from '../../components/launcher/hostSurfaceShell'
import { endLauncherPerfOpenSession, logLauncherPerf } from '../../workspace/launcher/perf'
import {
  TelemetryEvents,
  createDebouncedTracker,
  queryTelemetryProps,
  trackBehavior,
  trackLatencyFrom,
  telemetryNow,
} from '../../workspace/telemetry'
import type { LauncherItem, OutputIntent } from '../../workspace/launcher/types'
import { getPluginPermissionSnapshot } from '../../workspace/pluginPermissions'
import { selectLauncherVisibleItems } from '../../workspace/launcher/visibleItems'
import type { LauncherBrowseCategory } from '../../workspace/launcher/browseItems'
import { flash as flashNotice } from '../../workspace/notify'
import { withClipboardImageSave } from '../../shortcutHosts/clipboardImageSave'

type CurrentTextActionScope = { block: LauncherObjectBlock } & ReturnType<typeof captureCurrentTextDeliveryScope>
type CurrentTextExportScope = { block: LauncherObjectBlock } & ReturnType<typeof captureCurrentTextExportScope>

/** Host commands unrelated to the attached content; hidden from the default content-action list. */
const CONTENT_UNRELATED_HOST_KEYS: ReadonlySet<string> = new Set([
  'host:view:plugins',
  'host:view:settings',
  'host:view:ai-settings',
  'host:view:devtools',
  'host:view:quick-editor',
  'host:app-launcher:refresh',
])

type LauncherHostController = ReturnType<typeof useLauncherSession>['controller']

function createLauncherHostRuntime() {
  const currentTextScopes = new WeakMap<LauncherItem, CurrentTextActionScope>()
  const materialComparisonScopes = new WeakMap<LauncherItem, MaterialTextPair>()
  const currentTextExportScopes = new WeakMap<LauncherItem, CurrentTextExportScope>()
  let controller: LauncherHostController = null
  let fileTextRootVisible = false
  let textExportLifetime = 0
  let textExportMounted = true
  let textExportQueryGeneration = 0
  let clearItemPermissionFrame: () => void = () => {}
  return {
    setController(next: LauncherHostController) { controller = next },
    getController: () => controller,
    setFileTextRootVisible(visible: boolean) { fileTextRootVisible = visible },
    isFileTextRootVisible: () => fileTextRootVisible,
    setTextExportMounted(mounted: boolean) { textExportMounted = mounted },
    isTextExportMounted: () => textExportMounted,
    bumpTextExportLifetime() { textExportLifetime += 1 },
    getTextExportLifetime: () => textExportLifetime,
    bumpTextExportQueryGeneration() { textExportQueryGeneration += 1 },
    getTextExportQueryGeneration: () => textExportQueryGeneration,
    setClearItemPermissionFrame(fn: () => void) { clearItemPermissionFrame = fn },
    clearItemPermissionFrame() { clearItemPermissionFrame() },
    setCurrentTextScope(item: LauncherItem, scope: CurrentTextActionScope) { currentTextScopes.set(item, scope) },
    getCurrentTextScope(item: LauncherItem) { return currentTextScopes.get(item) },
    setMaterialComparisonScope(item: LauncherItem, pair: MaterialTextPair) { materialComparisonScopes.set(item, pair) },
    getMaterialComparisonScope(item: LauncherItem) { return materialComparisonScopes.get(item) },
    setCurrentTextExportScope(item: LauncherItem, scope: CurrentTextExportScope) { currentTextExportScopes.set(item, scope) },
    getCurrentTextExportScope(item: LauncherItem) { return currentTextExportScopes.get(item) },
  }
}

export function GlobalLauncherHost() {
  const {
    open,
    sessionId,
    overlay,
    locale,
    pluginSurfaceToolTarget,
    launcherHostSurfaceTarget,
  } = useAppStore(useShallow((s) => ({
    open: s.globalLauncherOpen,
    sessionId: s.globalLauncherSessionId,
    overlay: s.globalLauncherOverlay,
    locale: s.locale,
    pluginSurfaceToolTarget: s.pluginSurfaceToolTarget,
    launcherHostSurfaceTarget: s.launcherHostSurfaceTarget,
  })))
  const setOpen = useAppStore((s) => s.setGlobalLauncherOpen)
  const clearPluginSurfaceTool = useAppStore((s) => s.clearPluginSurfaceTool)
  const clearLauncherHostSurface = useAppStore((s) => s.clearLauncherHostSurface)
  const pluginRegistryVersion = usePluginRegistryVersion()
  const grantPluginPermissions = usePluginPermissionStore((s) => s.grantPermissions)
  const settingsDialogTarget = usePluginSettingsStore((s) => s.settingsDialogTarget)
  const closeSettingsDialog = usePluginSettingsStore((s) => s.closeSettingsDialog)
  const closeAfterActionRef = useRef<(intent?: OutputIntent) => void>(() => {})
  const focusSearchInputAfterBackRef = useRef<() => void>(() => {})
  const isKeyboardNavRef = useRef(false)
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const visibleSelectionItemsRef = useRef<readonly LauncherItem[]>([])
  const extraSelectionRowsRef = useRef<readonly SelectableExtraRow[]>([])
  const [browsingActions, setBrowsingActions] = useState(false)
  const [browseCategory, setBrowseCategory] = useState<LauncherBrowseCategory>('all')
  const [currentTextBusy, setCurrentTextBusy] = useState(false)
  const savedCommandHeight = useAppStore((s) => s.settings.globalLauncherCommandHeight)
  const [draggedCommandHeight, setDraggedCommandHeight] = useState<number | null>(null)
  const commandResizeRef = useRef<{ pointer: number; y: number; height: number; current: number } | null>(null)
  const [deliveryFailure, setDeliveryFailure] = useState<{ message: string; isCurrent: () => boolean } | null>(null)
  const deliveryGenerationRef = useRef(0)
  const hudMaterialRef = useRef<{ block: unknown; id: string } | null>(null)
  const currentTextDeliveryRef = useRef(createCurrentTextDelivery(setCurrentTextBusy))
  const materialComparisonRef = useRef(createMaterialComparison())
  const currentTextExportRef = useRef(createCurrentTextExport())
  const [hostRuntime] = useState(createLauncherHostRuntime)
  const launcherFavoriteKeys = useAppStore((s) => s.launcherFavoriteKeys)
  const { isImeComposingRef, handleCompositionStart, handleCompositionEnd } = useGlobalLauncherImeComposition()
  const [sessionRetention] = useState(createLauncherSessionRetention)
  const standaloneLauncher = isStandaloneLauncherWindow()
  const launcherSettingsTarget = settingsDialogTarget?.presentation === 'global-launcher'
    ? settingsDialogTarget
    : null
  const hostSurfaceTarget = launcherHostSurfaceTarget

  // Live query for suppress gate (session is declared below; ref stays current each render).
  const liveQueryRef = useRef('')
  const findClipboardAnswer = useCallback(async (text: string, signal: AbortSignal) => {
    void pluginRegistryVersion
    const items = await collectDynamicItems(text, 'global-launcher', locale, getPluginSettings, undefined, { includeHost: false, signal })
    return filterAvailableLauncherItems(items, 'global-launcher').find(item => item.directAnswer && !item.disabledReason)
  }, [locale, pluginRegistryVersion])
  const clipboardBlock = useClipboardObjectBlock({
    open, readClipboard: readLauncherClipboard, findAnswer: findClipboardAnswer, isRetained: sessionRetention.isHeld,
    onAnswer: (item, paste) => {
      const active = controllerRef.current
      if (!active || active.getState().busy) return
      void active.selectItem({ ...item, execute: context => item.execute({ ...context, api: {
        ...context.api,
        copyText: paste ? text => context.api.pasteToForegroundApp(text) : context.api.copyText,
      } }) })
    },
  })
  const {
    block: clipboardMaterialBlock,
    getMaterialGeneration,
    hasMaterial,
    clearMaterial,
    cancelFileTextRead,
    beginTextPair,
    discardRetainedMaterial,
    hasNewPendingMaterial,
  } = clipboardBlock
  // Recommendations while block is mounted (exit keeps mode stable to avoid ranking jank).
  const objectBlockText = getObjectBlockRecommendationText(clipboardMaterialBlock)
  const [foregroundAppState, setForegroundAppState] = useState<{ sessionId: number; name: string | undefined }>({
    sessionId: -1,
    name: undefined,
  })
  const foregroundApp = open && foregroundAppState.sessionId === sessionId ? foregroundAppState.name : undefined

  const makeLauncherApi = useCallback((api: Parameters<typeof withClipboardImageSave>[0], item?: Parameters<typeof withClipboardImageSave>[1]) =>
    withClipboardImageSave(
      createGlobalLauncherPluginApi(api),
      item,
      () => closeAfterActionRef.current(),
      () => { try { inputRef.current?.focus({ preventScroll: true }) } catch { /* best-effort retry focus */ } },
    ), [])
  const {
    query,
    rankingQuery,
    searchRecovery,
    setQuery: setSessionQuery,
    selectedIndex,
    setSelectedIndex,
    controller,
    controllerRef,
    controllerState,
    rankedItems: rankedLauncherItems,
    availableItems: availableLauncherItems,
    syncSelection,
    reset: resetSession,
  } = useLauncherSession({
    hostId: 'global-launcher',
    open,
    requestClose: intent => closeAfterActionRef.current(intent),
    collectDynamicWhenEmpty: true,
    objectBlockText,
    getMaterialGeneration: clipboardBlock.getMaterialGeneration,
    keepInputAsBlock: clipboardBlock.attachQueryAsBlock,
    foregroundApp,
    makeApi: makeLauncherApi,
    visibleSelectionItemsRef,
    extraSelectionRowsRef,
    isResuming: sessionRetention.isHeld,
  })
  useLayoutEffect(() => {
    hostRuntime.setController(controller)
  }, [hostRuntime, controller])
  const setQuery = useCallback((value: string) => {
    if (liveQueryRef.current !== value) hostRuntime.bumpTextExportQueryGeneration()
    liveQueryRef.current = value
    setSessionQuery(value)
  }, [hostRuntime, setSessionQuery])
  useLayoutEffect(() => {
    hostRuntime.setTextExportMounted(true)
    return () => {
      hostRuntime.setTextExportMounted(false)
    }
  }, [hostRuntime])
  useLayoutEffect(() => {
    liveQueryRef.current = query
  }, [query])
  // A failed delivery belongs to the visible material and flow, never the next
  // query or window session. Keep it readable in the existing error region.
  const deliveryScope = useMemo(
    () => {
      void open
      void query
      void clipboardMaterialBlock
      void controllerState
      void pluginSurfaceToolTarget
      void launcherHostSurfaceTarget
      void settingsDialogTarget
      return {}
    },
    [open, query, clipboardMaterialBlock, controllerState, pluginSurfaceToolTarget, launcherHostSurfaceTarget, settingsDialogTarget],
  )
  const [prevDeliveryScope, setPrevDeliveryScope] = useState(deliveryScope)
  if (prevDeliveryScope !== deliveryScope) {
    setPrevDeliveryScope(deliveryScope)
    setDeliveryFailure(null)
  }
  useLayoutEffect(() => {
    deliveryGenerationRef.current += 1
  }, [deliveryScope])
  // An explicit content handoff starts a new command search; ordinary Back keeps it.
  useEffect(() => subscribePendingObjectBlock(() => {
    setQuery('')
    setBrowsingActions(false)
    setBrowseCategory('all')
  }), [setQuery])
  const trackQueryChangeRef = useRef(
    createDebouncedTracker(TelemetryEvents.launcherQueryChange, 280),
  )
  useEffect(() => {
    if (!open) {
      trackQueryChangeRef.current.cancel()
      return
    }
    // Debounced typing signal for behavior funnel (not every keystroke).
    trackQueryChangeRef.current(queryTelemetryProps(query))
  }, [open, query])

  const objectActions = useMemo(() => {
    if (!clipboardBlock.block) return []
    return recommendActionsForBlock(clipboardBlock.block)
  }, [clipboardBlock.block])

  // Keep the panel tree warm after the first open so later hotkeys do not pay a
  // full remount (was ~190–300ms open:event-to-first-paint on every show).
  // Adjust during render (not useEffect) so the first open mounts in the same commit.
  const [panelMounted, setPanelMounted] = useState(false)
  if (open && !panelMounted) {
    setPanelMounted(true)
  }

  useEffect(() => {
    if (!open) {
      // Close ends the perf open session so agents can bound NDJSON by openId.
      endLauncherPerfOpenSession({ reason: 'launcher-closed' })
      return
    }
    trackBehavior(TelemetryEvents.launcherOpen, { host: 'global-launcher' })
    // Measure in the next task after the first render opportunity. Avoid a
    // second rAF: hidden-to-visible WKWebViews can throttle it for ~500ms even
    // after the launcher is accepting input. This is not a pixel-present probe.
    let paintTimer = 0
    const raf = requestAnimationFrame(() => {
      paintTimer = window.setTimeout(() => {
        const t0 = (window as unknown as { __hivenLauncherOpenT0?: number }).__hivenLauncherOpenT0
        if (typeof t0 !== 'number') return
        ;(window as unknown as { __hivenLauncherOpenT0?: number }).__hivenLauncherOpenT0 = undefined
        const durationMs = Math.round((performance.now() - t0) * 10) / 10
        logLauncherPerf('open:event-to-first-paint', {
          kind: 'latency',
          durationMs,
        })
        trackLatencyFrom(TelemetryEvents.launcherFirstPaint, t0)
      }, 0)
    })
    return () => {
      cancelAnimationFrame(raf)
      window.clearTimeout(paintTimer)
    }
  }, [open])

  // Only look up the foreground app when some candidate can actually use it.
  const anyCandidateAcceptsApps = useMemo(
    () => availableLauncherItems.some((item) => (item.accepts?.apps?.length ?? 0) > 0),
    [availableLauncherItems],
  )
  useEffect(() => {
    if (!open || !anyCandidateAcceptsApps) return
    // Defer after first paint — AppKit foreground lookup must not delay show.
    let cancelled = false
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          if (!hasTauriBridge()) {
            if (!cancelled) setForegroundAppState({ sessionId, name: undefined })
            return
          }
          const { invoke } = await import('@tauri-apps/api/core')
          const foreground = await invoke<{ appName?: string | null } | null>('current_foreground_app_context')
          if (cancelled) return
          const name = foreground?.appName?.trim()
          setForegroundAppState({ sessionId, name: name || undefined })
        } catch {
          if (!cancelled) setForegroundAppState({ sessionId, name: undefined })
        }
      })()
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [anyCandidateAcceptsApps, open, sessionId])

  useEffect(() => {
    // Native show_launcher already switches to English IME before show.
    // Frontend must NOT call prepare again (duplicate TIS on main thread).
    // Restore previous input source only when leaving the open state.
    if (!open) return
    return () => {
      void restoreLauncherInputSource().catch((error) => {
        console.warn('[hiven] Failed to restore launcher input source:', error)
      })
    }
  }, [open])

  const {
    surfaceFrame,
    setSurfaceFrame,
    activeSurfaceFrame,
    surfaceFocusVersion,
    openPluginSurface,
    leaveSurface,
    requestSurfaceBack,
    requestSurfaceClose,
  } = useGlobalLauncherSurfaceFrame({
    open,
    pluginRegistryVersion,
    pluginSurfaceToolTarget,
    closeLauncher: () => closeAfterActionRef.current(),
    // ESC/back pops the tool surface; keep the launcher open and refocus search.
    onReturnedToList: () => focusSearchInputAfterBackRef.current(),
  })
  const surfaceKey = surfaceFrame && activeSurfaceFrame && !hostSurfaceTarget && !launcherSettingsTarget
    ? `${surfaceFrame.source}:${surfaceFrame.pluginId}:${surfaceFrame.surfaceId}:${surfaceFocusVersion}`
    : null
  const resizableSurface = standaloneLauncher && !window.__HIVEN_SANDBOX__ && !window.__HIVEN_WEB_NATIVE_BRIDGE__ && surfaceKey !== null
    && activeSurfaceFrame?.surface.shell?.resizable === true
  const surfaceBackgroundIdle = useLauncherSurfaceBackgroundIdle(
    open && surfaceKey !== null ? surfaceFrame : null,
  )

  useEffect(() => {
    if (!standaloneLauncher || !isNativeDesktopRuntime()) return
    let disposed = false
    let stop: (() => void) | undefined
    void subscribeLauncherObjectHandoff({
      prepare: () => useAppStore.getState().openGlobalLauncherOverlay(),
      getGeneration: getMaterialGeneration,
      accept: (block) => {
        const generation = getMaterialGeneration()
        if (generation === undefined) return false
        if (!hasMaterial(block)) {
          setPendingObjectBlock(block, { persist: true })
          if (getMaterialGeneration() === generation) return false
        }
        useAppStore.getState().clearPluginSurfaceTool()
        useAppStore.getState().clearLauncherHostSurface()
        useAppStore.setState({ previousLauncherHostSurfaceTarget: null })
        setSurfaceFrame(null)
        controllerRef.current?.reset()
        const settings = usePluginSettingsStore.getState()
        if (settings.settingsDialogTarget?.presentation === 'global-launcher') settings.closeSettingsDialog()
        return true
      },
    }).then((unlisten) => { if (disposed) unlisten(); else stop = unlisten }).catch((error) => {
      console.warn('[hiven] Could not listen for launcher object handoffs:', error)
    })
    return () => { disposed = true; stop?.() }
  }, [standaloneLauncher, getMaterialGeneration, hasMaterial, setSurfaceFrame, controllerRef])

  // Root list + collect-input keep the caret; result/param/surface own their own focus.
  const retainSearchFocus = useMemo(() => {
    if (surfaceFrame || launcherSettingsTarget || hostSurfaceTarget) return false
    const top = controllerState?.frames[controllerState.frames.length - 1]
    if (!top || top.kind === 'list') return true
    if (top.kind === 'collect-input') return true
    return false
  }, [controllerState, hostSurfaceTarget, launcherSettingsTarget, surfaceFrame])

  const { restoreFocus, focusSearchInputAfterBack, bindSearchInputRef } = useGlobalLauncherFocusSession({
    open,
    inputRef,
    setQuery,
    setSelectedIndex,
    retainSearchFocus,
    isResuming: sessionRetention.isHeld,
  })

  useEffect(() => {
    focusSearchInputAfterBackRef.current = focusSearchInputAfterBack
  }, [focusSearchInputAfterBack])

  useGlobalLauncherSurfaceRegistry({
    open,
    standaloneLauncher,
    launcherSettingsTarget,
    hostSurfaceTarget: hostSurfaceTarget as never,
    surfaceFrame,
    activeSurfaceFrame,
    controllerReset: useCallback(() => {
      if (sessionRetention.isHeld()) return
      setSurfaceFrame(null)
      controllerRef.current?.reset()
    }, [controllerRef, sessionRetention, setSurfaceFrame]),
  })
  // Runs after every open-edge consumer above; later closes start unretained.
  useEffect(() => {
    if (open) sessionRetention.release()
  }, [open, sessionRetention])
  useEffect(() => sessionRetention.release, [sessionRetention])

  // Ranking and execution share the live query snapshot.
  const hasContentBlock = Boolean(clipboardBlock.block)
  const rankedVisible = useMemo(() => {
    void pluginRegistryVersion
    // With content attached and no search typed, only content-related actions are listed.
    // Image-input tools are offered only as pins for an attached image Block.
    const textRows = rankedLauncherItems.filter((item) => !item.imageInput)
    const contentRows = hasContentBlock && !rankingQuery.trim()
      ? textRows.filter((item) => !CONTENT_UNRELATED_HOST_KEYS.has(item.systemKey))
      : textRows
    return buildGlobalLauncherItems({
      rankedLauncherItems: contentRows,
      query: rankingQuery,
      locale,
    })
  }, [hasContentBlock, locale, pluginRegistryVersion, rankingQuery, rankedLauncherItems])

  /**
   * Object Block host rows pinned near the top of the composed list.
   *
   * Ranking / textMatch no longer shows static recommendActionsForBlock entries
   * (RecommendedActionRow UI is disabled). Text delivery follows the attached
   * payload, including after editing, and keeps the existing search filtering.
   */
  const pinnedObjectActionItems = useMemo((): GlobalLauncherItem[] => {
    const block = clipboardMaterialBlock
    if (!block) return []

    const q = rankingQuery.trim().toLowerCase()
    const hasText = Boolean((block.payloadText ?? block.preview)?.length)
    const isMedia = block.kind === 'image' || block.kind === 'files'

    let actions: RecommendedAction[]
    if (block.source === 'history-item') {
      actions = objectActions
    } else if (hasText && !isMedia) {
      actions = objectActions.length > 0
        ? objectActions
        : [OPEN_QUICK_EDITOR]
    } else actions = []

    const labelOf = (key: string) => ({ en: t('en', key), zh: t('zh', key) })
    const kindLabel =
      block.kind === 'image'
        ? labelOf('palette.kindLabelImage')
        : block.kind === 'files'
          ? labelOf('palette.kindLabelFiles')
          : block.source === 'history-item'
            ? labelOf('palette.kindLabelHistory')
            : block.source === 'tool-result'
              ? labelOf('palette.kindLabelResult')
              : block.source === 'query'
                ? labelOf('palette.currentTextSourceInput')
                : labelOf('palette.kindLabelClipboard')

    const providerLabel = (action: RecommendedAction) =>
      action.provider ? pickLocale(locale, action.providerZh ?? action.provider, action.provider) : ''

    const textScope: CurrentTextActionScope = {
      block,
      ...captureCurrentTextDeliveryScope({
        block,
        getMaterialGeneration,
        hasMaterial,
        getController: () => hostRuntime.getController(),
        isOpen: () => useAppStore.getState().globalLauncherOpen,
        isRootVisible: () => {
          const state = useAppStore.getState()
          return hostRuntime.isFileTextRootVisible() &&
            !state.pluginSurfaceToolTarget && !state.launcherHostSurfaceTarget &&
            usePluginSettingsStore.getState().settingsDialogTarget?.presentation !== 'global-launcher'
        },
      }),
    }

    const items = actions
      .filter((action) => {
        if (!q) return true
        return (
          action.title.toLowerCase().includes(q) ||
          action.titleZh.toLowerCase().includes(q) ||
          action.id.toLowerCase().includes(q)
        )
      })
      .map((action) => {
        const title = pickLocale(locale, action.titleZh, action.title)
        const domainItem: LauncherItem = {
          systemKey: `object-action:${action.id}`,
          kind: 'host',
          display: {
            title,
            titleI18n: { en: action.title, zh: action.titleZh },
            icon: action.icon,
            subtitle: providerLabel(action),
            kindLabel: kindLabel.en,
            kindLabelI18n: kindLabel,
          },
          behavior: { type: 'perform' },
          execute: async () => ({ ok: true }),
        }
        if (isCurrentTextDeliveryAction(action.id)) hostRuntime.setCurrentTextScope(domainItem, textScope)
        return {
          kind: 'domain' as const,
          id: domainItem.systemKey,
          title,
          subtitle: providerLabel(action),
          icon: action.icon,
          domainItem,
        }
      })
    const imagePayload = block.kind === 'image' ? block.payloadImage : undefined
    if (imagePayload) {
      const image = imageBlockInput(imagePayload)
      for (const tool of availableLauncherItems) {
        if (!tool.imageInput) continue
        const title = pickLocale(locale, tool.display.titleI18n?.zh ?? tool.display.title, tool.display.titleI18n?.en ?? tool.display.title)
        if (q && !title.toLowerCase().includes(q) && !tool.display.aliases?.some((alias) => alias.toLowerCase().includes(q))) continue
        const domainItem: LauncherItem = {
          ...tool,
          display: { ...tool.display, kindLabel: kindLabel.en, kindLabelI18n: kindLabel },
          execute: (ctx) => tool.execute({ ...ctx, image }),
        }
        items.push({ kind: 'domain', id: domainItem.systemKey, title, subtitle: tool.productProvider ?? '', icon: domainItem.display.icon, domainItem })
      }
    }
    const pair = beginTextPair()
    const compareTitles = { en: t('en', 'palette.comparePreviousMaterial'), zh: t('zh', 'palette.comparePreviousMaterial') }
    if (pair && (!q || compareTitles.en.toLowerCase().includes(q) || compareTitles.zh.includes(q) || CURRENT_MATERIAL_COMPARE_ACTION.includes(q))) {
      const title = t(locale, 'palette.comparePreviousMaterial')
      const domainItem: LauncherItem = {
        systemKey: `object-action:${CURRENT_MATERIAL_COMPARE_ACTION}`,
        kind: 'host', display: { title, titleI18n: compareTitles, icon: 'GitCompare', kindLabel: kindLabel.en, kindLabelI18n: kindLabel },
        behavior: { type: 'perform' }, execute: async () => ({ ok: true, keepOpen: true }),
        experienceRecord: false, recordUsage: false,
      }
      const queryGeneration = hostRuntime.getTextExportQueryGeneration()
      const lifetime = hostRuntime.getTextExportLifetime()
      hostRuntime.setMaterialComparisonScope(domainItem, { ...pair, isCurrent: () =>
        hostRuntime.isTextExportMounted() && hostRuntime.getTextExportLifetime() === lifetime &&
        hostRuntime.getTextExportQueryGeneration() === queryGeneration && pair.isCurrent() && textScope.isCurrent() })
      items.push({ kind: 'domain', id: domainItem.systemKey, title, subtitle: '', icon: domainItem.display.icon, domainItem })
    }
    // Host-only export has its own empty-text eligibility and no plugin output route.
    if (canExportCurrentText({ block, nativeDesktop: isNativeDesktopRuntime(), standaloneLauncher })) {
      const titleI18n = { en: t('en', 'palette.saveCurrentText'), zh: t('zh', 'palette.saveCurrentText') }
      if (!q || titleI18n.en.toLowerCase().includes(q) || titleI18n.zh.includes(q) || CURRENT_TEXT_EXPORT_ACTION.includes(q)) {
        const title = t(locale, 'palette.saveCurrentText')
        const domainItem: LauncherItem = {
          systemKey: `object-action:${CURRENT_TEXT_EXPORT_ACTION}`,
          kind: 'host', display: { title, titleI18n, icon: 'Save', kindLabel: kindLabel.en, kindLabelI18n: kindLabel },
          behavior: { type: 'perform' }, execute: async () => ({ ok: true, keepOpen: true }),
          experienceRecord: false, recordUsage: false,
        }
        hostRuntime.setCurrentTextExportScope(domainItem, {
          block,
          ...captureCurrentTextExportScope({
            block,
            getMaterialGeneration,
            hasMaterial,
            getController: () => hostRuntime.getController(),
            isOpen: () => useAppStore.getState().globalLauncherOpen,
            isRootVisible: () => {
              const state = useAppStore.getState()
              return hostRuntime.isFileTextRootVisible() && !state.pluginSurfaceToolTarget && !state.launcherHostSurfaceTarget &&
                usePluginSettingsStore.getState().settingsDialogTarget?.presentation !== 'global-launcher'
            },
            getQueryGeneration: () => hostRuntime.getTextExportQueryGeneration(),
            getLifetime: () => hostRuntime.isTextExportMounted() && useAppStore.getState().globalLauncherOpen
              ? hostRuntime.getTextExportLifetime() : undefined,
          }),
        })
        items.push({ kind: 'domain', id: domainItem.systemKey, title, subtitle: '', icon: domainItem.display.icon, domainItem })
      }
    }
    return items
  }, [availableLauncherItems, clipboardMaterialBlock, beginTextPair, getMaterialGeneration, hasMaterial, hostRuntime, locale, objectActions, rankingQuery, standaloneLauncher])

  const composedRankedItems = useMemo(() => (
    objectBlockText && clipboardBlock.block?.source !== 'history-item' && rankedVisible.length
      ? [rankedVisible[0], ...pinnedObjectActionItems, ...rankedVisible.slice(1)]
      : [...pinnedObjectActionItems, ...rankedVisible]
  ), [clipboardBlock.block?.source, objectBlockText, pinnedObjectActionItems, rankedVisible])
  const needsAvailableItems = !rankingQuery.trim() && (!clipboardBlock.block || browsingActions)
  const availableItems = useMemo(() => {
    if (!needsAvailableItems) return []
    return [
      ...pinnedObjectActionItems,
      ...buildGlobalLauncherItems({ rankedLauncherItems: availableLauncherItems.filter((item) => !item.imageInput), query: rankingQuery, locale }),
    ]
  }, [availableLauncherItems, locale, needsAvailableItems, pinnedObjectActionItems, rankingQuery])
  const availableItemKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const item of pinnedObjectActionItems) keys.add(item.id)
    for (const item of availableLauncherItems) {
      if (!item.imageInput) keys.add(item.systemKey)
    }
    return keys
  }, [availableLauncherItems, pinnedObjectActionItems])
  // Warm pinyin caches during idle so the first ASCII keystroke does not stall for 65–120ms.
  useEffect(() => {
    if (!open || availableLauncherItems.length === 0) return
    let cancelled = false
    const texts: string[] = []
    for (const item of availableLauncherItems) {
      texts.push(item.display.title)
      if (item.display.titleI18n?.zh) texts.push(item.display.titleI18n.zh)
      if (item.display.aliases) {
        for (const alias of item.display.aliases) texts.push(alias)
      }
    }
    const timer = window.setTimeout(() => {
      if (!cancelled) prewarmPinyinCache(texts)
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [availableLauncherItems, open])
  const launcherUsage = useAppStore(s => s.launcherUsageBySurface['global-launcher'])
  const persistedRecents = useAppStore(s => s.launcherPersistableRecents)
  const recentKeys = useMemo(() => [
    ...Object.entries(launcherUsage ?? {}).map(([key, value]) => ({ key, time: value.lastSelectedAt })),
    ...persistedRecents.map(row => ({ key: row.systemKey, time: row.lastSelectedAt })),
  ].sort((a, b) => b.time - a.time).map(row => row.key), [launcherUsage, persistedRecents])
  const visibleFiltered = useMemo(() => {
    const visible = selectLauncherVisibleItems({
      rankedItems: composedRankedItems,
      availableItems,
      favoriteKeys: launcherFavoriteKeys,
      recentKeys,
      hasMaterial: Boolean(clipboardBlock.block),
      query: rankingQuery,
      browse: browsingActions,
      browseCategory,
      browseItemOf: (item: GlobalLauncherItem) => item.domainItem,
      keyOf: (item: GlobalLauncherItem) => item.id,
    })
    const editorIds = new Set(objectActions.filter(action => action.defaultOutput === 'open-editor')
      .map(action => `object-action:${action.id}`))
    return [...visible.filter(item => !editorIds.has(item.id)), ...visible.filter(item => editorIds.has(item.id))]
  }, [availableItems, browseCategory, browsingActions, clipboardBlock.block, composedRankedItems, launcherFavoriteKeys, objectActions, recentKeys, rankingQuery])
  const visibleSelectionItems = useMemo(
    () => visibleFiltered.map((item) => item.domainItem),
    [visibleFiltered],
  )
  const clipboardHintKey = clipboardBlock.hint && !clipboardBlock.block
    ? `clipboard-hint:${clipboardBlock.hint.snapshot.hash}`
    : null
  const extraSelectionRows = useMemo<readonly SelectableExtraRow[]>(
    () => clipboardHintKey ? [{ index: -1, systemKey: clipboardHintKey }] : [],
    [clipboardHintKey],
  )
  // Drop a vanished/replaced hint pin before the next keyboard event can target its replacement.
  useLayoutEffect(() => {
    visibleSelectionItemsRef.current = visibleSelectionItems
    extraSelectionRowsRef.current = extraSelectionRows
    syncSelection()
  }, [extraSelectionRows, syncSelection, visibleSelectionItems])

  /**
   * Primitive resize trigger — controllerState object identity changes every setState.
   * For collect-input live preview: only signal empty vs has-preview (not each keystroke /
   * each preview text), so native window does not thrash while results replace in place.
   */
  const visibleDeliveryError = controllerState?.error || (deliveryFailure?.isCurrent() ? deliveryFailure.message : null)
  const controllerResizeKey = useMemo(() => {
    if (!controllerState) return 'idle'
    const top = controllerState.frames[controllerState.frames.length - 1]
    const topKind = top?.kind ?? 'none'
    const previewSignal = top?.kind === 'collect-input'
      ? `:${top.inputText.trim() ? 1 : 0}:${top.previewOutput?.choices?.length ? 1 : 0}`
      : ''
    return `${controllerState.busy ? 1 : 0}:${controllerState.frames.length}:${topKind}:${visibleDeliveryError ?? ''}${previewSignal}`
  }, [controllerState, visibleDeliveryError])

  // Guard duplicate dismissals while the native window is hiding.
  const closingRef = useRef(false)
  const resetLauncherSession = useCallback((options?: { preservePendingMaterial?: boolean }) => {
    sessionRetention.release()
    hostRuntime.bumpTextExportLifetime()
    clearMaterial({ preservePending: options?.preservePendingMaterial })
    clearPluginSurfaceTool()
    clearLauncherHostSurface()
    // Drop any suspended host (e.g. quick-editor under Diff) when fully closing.
    useAppStore.setState({ previousLauncherHostSurfaceTarget: null })
    setSurfaceFrame(null)
    hostRuntime.clearItemPermissionFrame()
    const settingsTarget = usePluginSettingsStore.getState().settingsDialogTarget
    if (settingsTarget?.presentation === 'global-launcher' || settingsTarget?.context?.surfaceId === 'global-launcher') {
      closeSettingsDialog()
    }
    setBrowsingActions(false)
    setBrowseCategory('all')
    isImeComposingRef.current = false
    resetSession()
  }, [clearMaterial, clearLauncherHostSurface, clearPluginSurfaceTool, closeSettingsDialog, hostRuntime, isImeComposingRef, resetSession, sessionRetention, setSurfaceFrame])

  useLayoutEffect(() => {
    if (!standaloneLauncher) return
    const resetForNativeOpen = () => {
      invalidateCurrentLauncherWindowResize()
      if (!useAppStore.getState().globalLauncherOpen) return
      cancelPendingPasteRecovery()
      if (sessionRetention.isHeld()) {
        sessionRetention.release()
        closingRef.current = false
        return
      }
      resetLauncherSession({ preservePendingMaterial: true })
      closingRef.current = false
    }
    window.addEventListener(LAUNCHER_NEW_SESSION_EVENT, resetForNativeOpen)
    return () => window.removeEventListener(LAUNCHER_NEW_SESSION_EVENT, resetForNativeOpen)
  }, [standaloneLauncher, resetLauncherSession, sessionRetention])

  const closeSession = useCallback((reason: 'esc-or-overlay' | 'blur' | 'after-action') => {
    const completed = reason === 'after-action'
    if (closingRef.current) return
    closingRef.current = true
    trackBehavior(TelemetryEvents.launcherClose, {
      reason,
      ...queryTelemetryProps(inputRef.current?.value ?? query),
    })
    if (reason === 'blur') {
      // Native exports still belong to the visible window; only content is kept.
      hostRuntime.bumpTextExportLifetime()
      isImeComposingRef.current = false
      sessionRetention.hold(() => {
        discardRetainedMaterial()
        resetLauncherSession({ preservePendingMaterial: true })
      })
    } else {
      resetLauncherSession({ preservePendingMaterial: !completed })
    }
    return closeGlobalLauncherWindow({
      standaloneLauncher,
      overlay,
      hideOverlayWindow: !completed,
      restoreFocus,
      setOpen,
      restoreForeground: reason === 'blur' ? 'never' : 'auto',
    }).finally(() => {
      // Validation stays visible, so there is no false→true open edge to reset this guard.
      if (window.__HIVEN_WEB_NATIVE_BRIDGE__) closingRef.current = false
    })
  }, [discardRetainedMaterial, hostRuntime, isImeComposingRef, overlay, query, resetLauncherSession, restoreFocus, sessionRetention, setOpen, standaloneLauncher])

  const closeLauncher = useCallback(() => closeSession('esc-or-overlay'), [closeSession])
  const closeLauncherOnBlur = useCallback(() => closeSession('blur'), [closeSession])
  const closeLauncherAfterAction = useCallback((intent?: OutputIntent) => {
    const closing = closeSession('after-action')
    if (intent === 'copy') void closing?.then(() => {
      if (!useAppStore.getState().globalLauncherOpen) flashNotice({ level: 'success', message: t(locale, 'outputActions.copied') })
    })
    return closing
  }, [closeSession, locale])

  const leaveHostSurface = useCallback(() => {
    clearLauncherHostSurface()
    focusSearchInputAfterBack()
  }, [clearLauncherHostSurface, focusSearchInputAfterBack])

  const closeHostSurface = closeLauncher

  useEffect(() => {
    closeAfterActionRef.current = closeLauncherAfterAction
  }, [closeLauncherAfterAction])

  const hasOpenSettingsOrModal = Boolean(
    launcherSettingsTarget
    || settingsDialogTarget
    || (typeof document !== 'undefined' && document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]')),
  )
  const effectiveCloseOnBlur = hasOpenSettingsOrModal
    ? false
    : getHostSurfaceShell(launcherHostSurfaceTarget)?.closeOnBlur

  useCloseStandaloneLauncherOnBlur({
    open,
    standaloneLauncher,
    closeOnBlur: effectiveCloseOnBlur,
    closeLauncher: closeLauncherOnBlur,
  })

  // Surfaces with closeOnBlur:false can stay open after app switch; exit if
  // the standalone window has not been foreground for STANDALONE_SURFACE_BACKGROUND_IDLE_MS.
  useAutoCloseStandaloneLauncherOnBackgroundIdle({
    open,
    standaloneLauncher,
    closeLauncher,
    paused: surfaceBackgroundIdle.paused,
    isPaused: surfaceBackgroundIdle.isPaused,
    restartVersion: surfaceBackgroundIdle.restartVersion,
  })

  // -1 focuses the clipboard hint above the command list.
  const hasClipboardHint = Boolean(clipboardBlock.hint && !clipboardBlock.block)
  const minSelectedIndex = hasClipboardHint ? -1 : 0
  const maxSelectedIndex = Math.max(0, visibleFiltered.length - 1)
  const clampedSelectedIndex = Math.min(Math.max(selectedIndex, minSelectedIndex), maxSelectedIndex)
  const selectedItem = clampedSelectedIndex < 0
    ? undefined
    : visibleFiltered.length === 1
      ? visibleFiltered[0]
      : visibleFiltered[clampedSelectedIndex]
  const activeResultFrame = controllerState?.frames.length
    ? controllerState.frames[controllerState.frames.length - 1]
    : null
  const {
    resultSelectedIndex,
    setResultSelectedIndex,
    selectedResultChoiceIds,
    activateResultChoice,
    activateSecondaryAction,
    toggleResultChoice,
  } = useGlobalLauncherResultFrame({
    controller,
    activeResultFrame: activeResultFrame?.kind === 'result' ? activeResultFrame : null,
  })

  useEffect(() => {
    if (activeResultFrame?.kind === 'result') {
      requestAnimationFrame(() => {
        if (!panelRef.current?.contains(document.activeElement)) {
          panelRef.current?.focus()
        }
      })
    }
  }, [activeResultFrame])

  useGlobalLauncherCollectInputPreview({
    open,
    controllerState,
    controllerRef,
    inputRef,
  })

  const {
    itemPermissionFrame,
    setItemPermissionFrame,
    selectItem,
    grantItemPermissionsAndRun,
    cancelItemPermissionPrompt,
  } = useGlobalLauncherSelectionController({
    controllerRef,
    standaloneLauncher,
    overlay,
    restoreFocus,
    setOpen,
    clearPluginSurfaceTool,
    openPluginSurface,
    grantPluginPermissions: grantPluginPermissions as never,
    focusSearchInputAfterBack,
    objectBlockText: clipboardBlock.block?.payloadText ?? undefined,
    objectBlockTextIsFileContent: clipboardBlock.block?.meta?.textOrigin === 'file-content',
    locale,
  })
  const commandMode = standaloneLauncher && !hostSurfaceTarget && !launcherSettingsTarget && (!surfaceFrame || activeSurfaceFrame?.surface.shell?.mode === 'command') && !itemPermissionFrame && (
    activeSurfaceFrame?.surface.shell?.mode === 'command' ||
    (activeResultFrame?.kind === 'collect-input' && !activeResultFrame.item.suggest && !activeResultFrame.item.metadataInput)
    || (activeResultFrame?.kind === 'result' && activeResultFrame.output.selection?.type !== 'multi' && (activeResultFrame.retryOnly || isSingleTextResult(activeResultFrame.output.choices)))
  )
  const requestedCommandHeight = draggedCommandHeight ?? savedCommandHeight
  const commandHeight = requestedCommandHeight == null ? undefined : Math.max(318, Math.min(640, requestedCommandHeight))
  useStandaloneLauncherResize({
    open,
    standaloneLauncher,
    panelRef,
    hostSurfaceTarget: hostSurfaceTarget as never,
    launcherSettingsTarget,
    surfaceShell: activeSurfaceFrame?.surface.shell,
    surfaceKey,
    visibleFilteredLength: visibleFiltered.length,
    controllerResizeKey: `${controllerResizeKey}:${locale}:${clipboardBlock.canReadFileText}:${clipboardBlock.isReadingFileText}:${clipboardBlock.fileTextError ?? ''}`,
    commandHeight: commandMode ? commandHeight : undefined,
  })

  useLayoutEffect(() => {
    hostRuntime.setFileTextRootVisible(!surfaceFrame && !itemPermissionFrame)
    hostRuntime.setClearItemPermissionFrame(() => setItemPermissionFrame(null))
  }, [hostRuntime, itemPermissionFrame, setItemPermissionFrame, surfaceFrame])

  // Reset synchronously on external closes, before the hidden WebView can throttle React.
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if ((state.pluginSurfaceToolTarget && state.pluginSurfaceToolTarget !== previous.pluginSurfaceToolTarget) ||
      (state.launcherHostSurfaceTarget && state.launcherHostSurfaceTarget !== previous.launcherHostSurfaceTarget)) {
      cancelFileTextRead()
    }
    if (!previous.globalLauncherOpen && state.globalLauncherOpen) {
      hostRuntime.bumpTextExportLifetime()
      closingRef.current = false
      // Settle retained content before any open-edge effect reads it. An explicit
      // target or a new handoff block starts fresh instead of resuming.
      const canResume = !state.pluginSurfaceToolTarget && !state.launcherHostSurfaceTarget
        && !usePluginSettingsStore.getState().settingsDialogTarget && !hasNewPendingMaterial()
      if (sessionRetention.settleOnOpen(canResume)) {
        discardRetainedMaterial()
        setSurfaceFrame(null)
        hostRuntime.clearItemPermissionFrame()
        setBrowsingActions(false)
        setBrowseCategory('all')
      }
    } else if (previous.globalLauncherOpen && !state.globalLauncherOpen && !closingRef.current) {
      closingRef.current = true
      resetLauncherSession()
    }
  }), [cancelFileTextRead, controllerRef, discardRetainedMaterial, hasNewPendingMaterial, hostRuntime, resetLauncherSession, sessionRetention, setSurfaceFrame])

  useEffect(() => usePluginSettingsStore.subscribe((state) => {
    if (state.settingsDialogTarget?.presentation === 'global-launcher') cancelFileTextRead()
  }), [cancelFileTextRead])

  const leaveActionBrowser = useCallback(() => {
    if (!browsingActions) return false
    setBrowsingActions(false)
    setBrowseCategory('all')
    setSelectedIndex(0, { pin: false })
    focusSearchInputAfterBack()
    return true
  }, [browsingActions, focusSearchInputAfterBack, setSelectedIndex])

  useGlobalLauncherHostEscape({
    open,
    isImeComposingRef,
    controllerRef,
    closeLauncher,
    focusSearchInputAfterBack,
    onRootBack: leaveActionBrowser,
  })


  const pastePreviewText = useCallback(async (text: string, isCurrent: () => boolean, options?: { historyText?: boolean; via?: string }): Promise<{ ok: true } | { ok: false; message: string; fallback?: 'copied' | 'none' }> => {
    const startedAt = telemetryNow()
    trackBehavior(TelemetryEvents.pasteText, { textLength: text.length, via: options?.via ?? 'result-preview' })
    const permissions = options?.historyText
      ? getPluginPermissionSnapshot('builtin', 'clipboard-history', ['clipboard.write', 'accessibility.paste'])
      : undefined
    const owner = captureLauncherPasteOwner({ isCurrent, complete: false })
    const result = await createPluginPaste(permissions, undefined, { ownerSource: { capture: () => owner } }).pasteText(text)
    trackLatencyFrom(TelemetryEvents.pasteLatency, startedAt, {
      ok: result.ok,
      textLength: text.length,
      via: options?.via ?? 'result-preview',
    })
    if (isPasteCancelled(result)) return { ok: false, message: '' }
    if (!result.ok) {
      // A clipboard fallback is recoverable, but is not a delivered output.
      return { ok: false, message: result.message || t(locale, 'palette.quickEntryError'), fallback: result.fallback }
    }
    return { ok: true }

  }, [locale])


  const executeCurrentTextAction = useCallback(async (scope: CurrentTextActionScope, action: CurrentTextDeliveryAction) => {
    if (!scope.isCurrent()) return
    const generation = ++deliveryGenerationRef.current
    if (hudMaterialRef.current?.block !== scope.block) hudMaterialRef.current = { block: scope.block, id: crypto.randomUUID() }
    const operation = hudMaterialRef.current.id
    setDeliveryFailure(null)
    const result = await currentTextDeliveryRef.current({
      ...scope,
      action,
      copyText: writeClipboardText,
      pasteText: (text, isCurrent) => pastePreviewText(text, isCurrent, {
        historyText: scope.block.source === 'history-item', via: 'current-material',
      }),
    })
    if (!result || generation !== deliveryGenerationRef.current || !scope.isCurrent()) return
    if (!result.ok) {
      if (result.message) {
        setDeliveryFailure({ message: result.message, isCurrent: scope.isCurrent })
        const outcome = action.startsWith('copy-') ? 'copy-failed' : result.fallback === 'copied' ? 'copied-paste-failed' : 'paste-failed'
        flashNotice({ level: 'error', message: t(locale, `hud.result.${outcome}`) }, { operation, revision: generation })
      }
    }
    else {
      const closing = closeLauncherAfterAction()
      const closedSession = useAppStore.getState().globalLauncherSessionId + (standaloneLauncher || overlay ? 1 : 0)
      await closing
      const current = useAppStore.getState()
      if (current.globalLauncherSessionId === closedSession && !current.globalLauncherOpen) {
        flashNotice({ level: 'success', message: t(locale, action.startsWith('copy-') ? 'palette.copied' : 'hud.pasted') }, { operation, revision: generation })
      }
    }
  }, [closeLauncherAfterAction, locale, overlay, pastePreviewText, standaloneLauncher])

  const executeCurrentTextExport = useCallback(async (scope: CurrentTextExportScope) => {
    if (!standaloneLauncher || !isNativeDesktopRuntime() || !scope.isCurrent() || currentTextExportRef.current.isBusy()) return
    const generation = ++deliveryGenerationRef.current
    setDeliveryFailure(null)
    const result = await currentTextExportRef.current({
      ...scope,
      labels: {
        dialogTitle: t(locale, 'palette.currentTextExportDialogTitle'),
      },
      acquireFocusLease: () => acquireLauncherNativeDialogFocus(scope.isCurrentLifetime),
    })
    if (!result || generation !== deliveryGenerationRef.current || !scope.isCurrent()) return
    try { inputRef.current?.focus({ preventScroll: true }) } catch { /* best-effort caret restore */ }
    if (result.status === 'error') {
      setDeliveryFailure({ message: t(locale, CURRENT_TEXT_EXPORT_ERROR_KEYS[result.code]), isCurrent: scope.isCurrent })
    }
  }, [locale, standaloneLauncher])

  const executeObjectAction = useCallback(async (action: RecommendedAction, target: RecommendedOutputTarget) => {
    const block = clipboardMaterialBlock
    if (!block) return
    // Text rows must use their captured material/session scope below.
    if (isCurrentTextDeliveryAction(action.id)) return
    const generation = ++deliveryGenerationRef.current
    setDeliveryFailure(null)
    const startedAt = telemetryNow()
    trackBehavior(TelemetryEvents.objectActionExecute, {
      actionId: action.id,
      target,
      blockKind: block.kind,
      blockSource: block.source,
    })

    // History image/files blobs live in clipboard-history private storage
    const historyPermissions = getPluginPermissionSnapshot('builtin', 'clipboard-history', [
      'clipboard.write',
      'clipboard.image',
      'clipboard.files',
      'clipboard.history',
      'storage.private',
      'storage.blob',
      'accessibility.paste',
    ])
    const historyStorage = createPluginPrivateStorage('builtin', 'clipboard-history', historyPermissions)
    const historyClipboard = createPluginClipboard('clipboard-history', historyPermissions, historyStorage)
    const materialGeneration = getMaterialGeneration()
    const pasteOwner = captureLauncherPasteOwner({
      complete: false,
      isCurrent: () => getMaterialGeneration() === materialGeneration && hasMaterial(block),
    })
    const historyPaste = createPluginPaste(historyPermissions, historyStorage, { ownerSource: { capture: () => pasteOwner } })
    let pasteAttempted = false
    let pasteCancelled = false
    const requirePasteDelivery = (result: PluginPasteResult) => {
      pasteAttempted = true
      if (isPasteCancelled(result)) {
        pasteCancelled = true
        throw new Error('')
      }
      if (!result.ok) throw new Error(result.message || t(locale, 'palette.quickEntryError'))
    }

    const result = await executeRecommendedAction({ block, action, target }, {
      copyText: writeClipboardText,
      openInEditor: async (text, options) => {
        const { overwriteQuickEditorText } = await import('../../workspace/quickEditor/quickEditorRequests')
        await overwriteQuickEditorText(text, {
          language: options?.language,
          source: block.source,
        })
      },
      openPluginSurface: async (pluginId, options) => {
        await openPluginSurface({
          source: 'builtin' as PluginSettingsSource,
          pluginId,
          surfaceId: 'main',
          initialText: options?.initialText,
        })
      },
      openPluginTool: async (pluginId, toolId, text) => {
        await ensurePluginRuntimeReady('builtin')
        if (getMaterialGeneration() !== materialGeneration || !hasMaterial(block)) return
        const item = filterAvailableLauncherItems(collectStaticCandidates('global-launcher'), 'global-launcher')
          .find(candidate => candidate.systemKey === getPluginToolItemKey(pluginId, toolId) && candidate.source === 'builtin')
        if (!item || !controllerRef.current) throw new Error(t(locale, 'palette.actionErrorUnavailable'))
        selectItem(buildGlobalLauncherItems({ rankedLauncherItems: [{ ...item, initialInputText: text }], query: '', locale })[0], true)
      },
      getPluginSurfaceInitialTextMode: (pluginId) => getPluginSurfaceDefinition({ source: 'builtin', pluginId, surfaceId: 'main' })?.surface.initialTextMode,
      readLocalFileText: async (path) => {
        const { invoke } = await import('@tauri-apps/api/core')
        return invoke<string>('read_text_material_file', { path })
      },
      pasteText: async (text) => {
        requirePasteDelivery(await historyPaste.pasteText(text))
      },
      pasteImage: async (blobId) => {
        requirePasteDelivery(await historyPaste.pasteImage(blobId))
      },
      writeImage: async (blobId) => {
        await historyClipboard.writeImage(blobId)
      },
      pasteFiles: async (paths) => {
        requirePasteDelivery(await historyPaste.pasteFiles(paths))
      },
    })

    trackLatencyFrom(TelemetryEvents.objectActionLatency, startedAt, {
      actionId: action.id,
      target,
      ok: result.ok,
      blockKind: block.kind,
    })

    if (pasteAttempted && (pasteCancelled || !pasteOwner?.isCurrent())) return
    if (!result.ok) {
      if (generation !== deliveryGenerationRef.current) return
      setDeliveryFailure({
        message: result.error === 'ExecutionFailed' && result.detail
          ? result.detail
          : t(locale, ACTION_ERROR_KEYS[result.error]),
        isCurrent: () => getMaterialGeneration() === materialGeneration && hasMaterial(block),
      })
      return
    }

    if (result.ok) {
      // Navigation into another Launcher surface is continuation, not completion.
      if (target === 'open-plugin-surface' || target === 'open-plugin-tool' || useAppStore.getState().launcherHostSurfaceTarget) {
        clearMaterial()
        setQuery('')
      } else {
        closeLauncherAfterAction()
      }
    }
  }, [clipboardMaterialBlock, getMaterialGeneration, hasMaterial, clearMaterial, closeLauncherAfterAction, locale, openPluginSurface, setQuery, selectItem, controllerRef])

  const selectItemWithObjectActions = useCallback((item: GlobalLauncherItem | undefined, customizeParams = false) => {
    if (!item) return
    // Support both current prefix and the retired history-only prefix.
    const objectActionId = item.id.startsWith('object-action:')
      ? item.id.slice('object-action:'.length)
      : item.id.startsWith('history-object-action:')
        ? item.id.slice('history-object-action:'.length)
        : null
    if (objectActionId === CURRENT_MATERIAL_COMPARE_ACTION) {
      const pair = item.kind === 'domain' ? hostRuntime.getMaterialComparisonScope(item.domainItem) : undefined
      if (!pair?.isCurrent()) return
      cancelFileTextRead()
      setDeliveryFailure(null)
      void materialComparisonRef.current(pair, {
        prepare: () => ensurePluginRuntimeReady('builtin'),
        available: () => {
          const definition = pluginRegistry.getPluginDefinition('text-diff', 'builtin')
          return isCurrentBundledDefinition('text-diff', 'builtin', definition) &&
            pluginRegistry.getPluginLifetime('text-diff', 'builtin').active &&
            Boolean(definition?.ui?.surfaces?.some(surface => surface.id === 'main'))
        },
        titles: { previous: t(locale, 'palette.previousMaterial'), current: t(locale, 'palette.currentMaterial') },
        open: openLauncherHostedPluginSurface,
      }).then(error => {
        if (error && pair.isCurrent()) setDeliveryFailure({
          message: t(locale, error === 'too-large' ? 'palette.materialComparisonTooLarge' : 'palette.materialComparisonUnavailable'),
          isCurrent: pair.isCurrent,
        })
      })
      return
    }
    if (objectActionId === CURRENT_TEXT_EXPORT_ACTION) {
      const scope = item.kind === 'domain' ? hostRuntime.getCurrentTextExportScope(item.domainItem) : undefined
      if (!scope?.isCurrent()) return
      cancelFileTextRead()
      void executeCurrentTextExport(scope)
      return
    }
    if (objectActionId && isCurrentTextDeliveryAction(objectActionId)) {
      const scope = item.kind === 'domain' ? hostRuntime.getCurrentTextScope(item.domainItem) : undefined
      if (!scope?.isCurrent()) return
      cancelFileTextRead()
      void executeCurrentTextAction(scope, objectActionId)
      return
    }
    cancelFileTextRead()
    if (objectActionId != null) {
      const fromCatalog = objectActions.find((entry) => entry.id === objectActionId)
      const action: RecommendedAction = fromCatalog ?? { ...OPEN_QUICK_EDITOR, id: objectActionId }
      void executeObjectAction(action, action.defaultOutput)
      return
    }
    if (item.kind === 'domain' && item.domainItem.systemKey.startsWith('settings-field:')) {
      // Enter on the default top row is an explicit destination too. Keep its
      // identity while async results arrive behind the settings page.
      const index = visibleFiltered.findIndex((candidate) => candidate.id === item.id)
      if (index >= 0) setSelectedIndex(index)
    }
    selectItem(item, customizeParams)
  }, [cancelFileTextRead, executeCurrentTextAction, executeCurrentTextExport, executeObjectAction, hostRuntime, objectActions, selectItem, setSelectedIndex, visibleFiltered, locale])


  const beginDrag = useGlobalLauncherNativeDrag(standaloneLauncher)
  const backdropPointerDownRef = useRef(false)
  const beginResize = useCallback((direction: LauncherWindowResizeDirection) => {
    void startCurrentLauncherWindowResize(direction).catch((error) => {
      console.warn('[hiven] Failed to resize launcher window:', error)
    })
  }, [])

  // The launcher is always horizontally centered. In the standalone window the
  // window itself is positioned natively (see `center_launcher_window`); here
  // the panel just centers within whatever window renders it.
  const panelStyle = buildGlobalLauncherPanelStyle({
    hostSurfaceTarget: hostSurfaceTarget as never,
    launcherSettingsTarget,
    surfaceShell: activeSurfaceFrame?.surface.shell,
    standaloneLauncher,
  })
  if (commandMode && commandHeight !== undefined) {
    panelStyle.height = `${commandHeight - 24}px`
    panelStyle.maxHeight = `${commandHeight - 24}px`
  }

  useFocusGlobalLauncherSurfaceShell({
    panelRef,
    surfaceFrame,
    launcherSettingsTarget,
    hostSurfaceTarget,
    surfaceFocusVersion,
  })

  // Cold start: stay unmounted until first open. After that, hide with CSS so
  // the next hotkey reuses the React tree (input, list rows, icons).
  if (!panelMounted) return null

  return (
    <div
      className={`fixed inset-0 palette-overlay global-launcher-overlay${open ? ' open' : ''}`}
      style={{
        pointerEvents: open ? 'auto' : 'none',
        visibility: open ? 'visible' : 'hidden',
        zIndex: 1100,
      }}
      aria-hidden={!open}
      onPointerDownCapture={(event) => {
        // Native edge resize can finish with a click retargeted to the gutter.
        // Dismiss only an intentional background click, not that drag's end.
        backdropPointerDownRef.current = event.button === 0 && event.target === event.currentTarget
      }}
      onPointerCancel={() => { backdropPointerDownRef.current = false }}
      onClick={(event) => {
        const startedOnBackdrop = backdropPointerDownRef.current
        backdropPointerDownRef.current = false
        if (!open) return
        if (startedOnBackdrop && event.target === event.currentTarget) {
          // Never silently bypass unsaved-change protection or closeOnBlur:false surfaces via 12px gutter clicks.
          if (
            (typeof effectiveCloseOnBlur !== 'undefined' && effectiveCloseOnBlur === false)
            || (typeof surfaceBackgroundIdle !== 'undefined' && surfaceBackgroundIdle.isPaused())
          ) return
          closeLauncher()
        }
      }}
    >
      <GlobalLauncherPanel
        panelRef={panelRef}
        inputRef={inputRef}
        bindSearchInputRef={bindSearchInputRef}
        controllerRef={controllerRef}
        isImeComposingRef={isImeComposingRef}
        isKeyboardNavRef={isKeyboardNavRef}
        busy={currentTextBusy || (controllerState?.busy ?? false)}
        panelStyle={panelStyle}
        beginDrag={beginDrag as never}
        launcherSettingsTarget={launcherSettingsTarget}
        closeSettingsDialog={closeSettingsDialog}
        focusSearchInputAfterBack={focusSearchInputAfterBack}
        surfaceFrame={surfaceFrame}
        activeSurfaceFrame={activeSurfaceFrame}
        surfaceFillsWindow={resizableSurface}
        commandMode={commandMode}
        onSurfaceUnsavedChangesReport={surfaceBackgroundIdle.onUnsavedChangesReport}
        leaveSurface={leaveSurface}
        itemPermissionFrame={itemPermissionFrame}
        cancelItemPermissionPrompt={cancelItemPermissionPrompt}
        grantItemPermissionsAndRun={grantItemPermissionsAndRun}
        controllerState={controllerState && visibleDeliveryError !== controllerState.error
          ? { ...controllerState, error: visibleDeliveryError }
          : controllerState}
        resultSelectedIndex={resultSelectedIndex}
        setResultSelectedIndex={setResultSelectedIndex}
        selectedResultChoiceIds={selectedResultChoiceIds}
        activateResultChoice={activateResultChoice}
        activateSecondaryAction={activateSecondaryAction}
        pastePreviewText={pastePreviewText}
        toggleResultChoice={toggleResultChoice}
        closeLauncher={closeLauncher}
        visibleFiltered={visibleFiltered}
        selectedItem={selectedItem}
        selectedIndex={clampedSelectedIndex}
        setSelectedIndex={setSelectedIndex}
        selectItem={selectItemWithObjectActions as never}
        hostSurfaceTarget={hostSurfaceTarget}
        clearLauncherHostSurface={clearLauncherHostSurface}
        query={query}
        searchRecovery={searchRecovery}
        setQuery={(value) => {
          setBrowsingActions(false)
          setBrowseCategory('all')
          setQuery(value)
        }}
        browsingActions={browsingActions}
        browseCategory={browseCategory}
        onBrowseCategoryChange={(category) => {
          setSelectedIndex(0, { pin: false })
          setBrowseCategory(category)
        }}
        onBrowseActions={() => {
          setQuery('')
          setSelectedIndex(0, { pin: false })
          setBrowseCategory('all')
          setBrowsingActions(true)
          focusSearchInputAfterBack()
        }}
        onLeaveActionBrowser={leaveActionBrowser}
        availableItemKeys={availableItemKeys}
        locale={locale}
        searchPlaceholder={t(locale, 'palette.globalPlaceholder')}
        requestSurfaceBack={hostSurfaceTarget ? leaveHostSurface : requestSurfaceBack}
        requestSurfaceClose={hostSurfaceTarget ? closeHostSurface : requestSurfaceClose}
        handleCompositionStart={handleCompositionStart}
        handleCompositionEnd={handleCompositionEnd}
        clipboardBlock={clipboardBlock}
      />
      {open && resizableSurface && <WindowResizeHandles inset={8} onResizeStart={beginResize}
        onSouthEastResize={(size) => { void resizeCurrentLauncherWindowFromSouthEast(size) }} />}
      {open && commandMode && (
        <div className="launcher-command-resize" data-no-drag role="separator" aria-label={t(locale, 'palette.resizeCommandHeight')}
          aria-orientation="horizontal" aria-valuemin={318} aria-valuemax={640} aria-valuenow={commandHeight} tabIndex={0}
          style={{ top: 'calc(var(--launcher-command-height, 318px) - 18px)' }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.setPointerCapture(event.pointerId)
            const height = commandHeight ?? (panelRef.current?.getBoundingClientRect().height ?? 294) + 24
            commandResizeRef.current = { pointer: event.pointerId, y: event.screenY, height, current: height }
          }}
          onPointerMove={(event) => {
            const drag = commandResizeRef.current
            if (!drag || drag.pointer !== event.pointerId) return
            drag.current = Math.max(318, Math.min(640, Math.round(drag.height + event.screenY - drag.y)))
            setDraggedCommandHeight(drag.current)
          }}
          onPointerUp={(event) => {
            const drag = commandResizeRef.current
            if (!drag || drag.pointer !== event.pointerId) return
            commandResizeRef.current = null
            useAppStore.getState().updateSetting('globalLauncherCommandHeight', drag.current)
            setDraggedCommandHeight(null)
          }}
          onPointerCancel={() => { commandResizeRef.current = null; setDraggedCommandHeight(null) }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            useAppStore.getState().updateSetting('globalLauncherCommandHeight', Math.max(318, Math.min(640, (commandHeight ?? (panelRef.current?.getBoundingClientRect().height ?? 294) + 24) + (event.key === 'ArrowUp' ? -10 : 10))))
          }}
        />
      )}
    </div>
  )
}
