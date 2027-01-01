import { installPasteQueueHost } from './shortcutHosts/pasteQueue'
import { pruneUsageJournal } from './workspace/usageJournal'
import { hasTauriBridge, isNativeDesktopRuntime } from './utils/runtimeEnv'
import { useCallback, useEffect, useRef } from 'react'
import { useAppStore } from './store'
import type { GlobalLauncherPosition } from './store'
import { initConfigDir } from './configInit'
import { GlobalLauncherHost } from './launcher/hosts/GlobalLauncherHost'
import { PluginSettingsDialog } from './components/LazyPluginSettingsDialog'
import { ToastContainer } from './components/workspace/ToastContainer'
import { loadInstalledPluginsFromStore } from './workspace/pluginRuntime'
import { registerBundledPluginPackages } from './workspace/bundledPluginLoader'
import { initializePluginBackgrounds, setupBackgroundPermissionWatcher, setupBackgroundSettingsWatcher, stopAllPluginBackgrounds } from './workspace/pluginBackgroundManager'
import { runPluginStartupHooks, setupStartupPermissionWatcher } from './workspace/pluginHookManager'
import { refreshHostApplicationIndexOnStartup, subscribeInstalledAppsChangedEvent } from './workspace/appLauncher/hostAppLauncher'
import { prefetchDesktopWindowsOnStartup } from './workspace/desktopControl/windows'
import { registerHostLauncherProviders } from './workspace/launcher/hostProvider'
import { installGlobalPinnedLauncherHotkeys, routeGlobalPinnedLauncherShortcut } from './hotkeys/globalPinnedLauncher'
import { installPluginSurfaceShortcutHotkeys } from './hotkeys/pluginSurfaceShortcuts'
import { installClipboardImageSaveShortcuts } from './shortcutHosts/clipboardImageSave'
import { installAppHotkeys } from './hotkeys/appHotkeys'
import { installQuickEditorHotkeys } from './hotkeys/quickEditor'
import { consumePendingPluginSurfaceOpenTarget, isPluginSurfaceOpenTarget, openLauncherHostedPluginSurface } from './workspace/pluginSurfaceOpenRequest'
import { LAUNCHER_HOST_SURFACE_OPEN_EVENT, consumePendingLauncherHostSurfaceOpen, isLauncherHostSurfaceOpenRequest, isLauncherHostSurfaceTarget, openLauncherHostSurfaceLocally, openLauncherHostSurfaceRequestLocally } from './workspace/launcherHostSurfaceBridge'
import { LAUNCHER_NEW_SESSION_EVENT, LAUNCHER_PROGRAMMATIC_MOVE_EVENT } from './workspace/launcherWindowEvents'
import { LAUNCHER_SHOW_BLUR_GRACE_MS, suppressStandaloneLauncherBlur } from './workspace/launcherBlurGuard'
import { claimLauncherUserDragMove, onCurrentLauncherWindowMoved, setCurrentLauncherWindowPosition, type LauncherWindowMovedPosition } from './workspace/windowManager/launcherWindow'
import {
  beginLauncherPerfOpenSession,
  launcherPerfNow,
  logLauncherPerfDuration,
} from './workspace/launcher/perf'
import { CLIPBOARD_AGE_TRACKER_INTERVAL_MS, startClipboardAgeTracker } from './launcher/clipboard/clipboardSnapshot'
import { readClipboardTextForAgeTracker } from './launcher/clipboard/clipboardTextCache'
import { notifyClipboardActivity, setClipboardTickerForeground, subscribeClipboardChangeTicks } from './workspace/pluginClipboard'
import { serveSettingsTasks } from './workspace/settingsLauncherTasks'
import { startNativeValidationRelay } from './workspace/webNativeBridge'
import { useResolvedTheme } from './components/useResolvedTheme'
import { pluginRegistry } from './workspace/pluginRegistry'

// Register built-in panels

// Register first-party product plugin packages
registerHostLauncherProviders()
registerBundledPluginPackages()

export default function App() {
  return <LauncherRuntimeApp />
}

function syncDocumentTheme(theme: string) {
  document.documentElement.dataset.theme = theme
  document.body.dataset.theme = theme
}

function LauncherRuntimeApp() {
  const fontSize = useAppStore((s) => s.settings.fontSize)
  const rawTheme = useAppStore((s) => s.settings.theme)
  const locale = useAppStore((s) => s.locale)
  const theme = useResolvedTheme()
  const launcherWindowPosition = useAppStore((s) => s.settings.globalLauncherWindowPosition)
  const launcherProgrammaticMoveRef = useRef(false)
  const launcherProgrammaticMoveResetRef = useRef<number | undefined>(undefined)
  const nativeLauncherVisibleRef = useRef(!isNativeDesktopRuntime())

  const syncClipboardTickerForeground = useCallback((options?: {
    visible?: boolean
    wake?: boolean
    afterPaint?: boolean
  }) => {
    if (options?.visible !== undefined) {
      nativeLauncherVisibleRef.current = options.visible
    }
    const isDocumentVisible = typeof document === 'undefined' || !document.hidden
    const isOpen = useAppStore.getState().globalLauncherOpen
    const foreground = isOpen && (options?.visible === true || (isDocumentVisible && nativeLauncherVisibleRef.current))
    if (foreground && options?.wake && options.afterPaint) {
      setClipboardTickerForeground(true, { immediate: false })
      notifyClipboardActivity({ immediate: false })
      runAfterLauncherFirstPaint(() => {
        if (useAppStore.getState().globalLauncherOpen && nativeLauncherVisibleRef.current) {
          notifyClipboardActivity({ immediate: true })
        }
      })
      return
    }
    setClipboardTickerForeground(foreground, { immediate: false })
    if (foreground && options?.wake) {
      notifyClipboardActivity({ immediate: true })
    }
  }, [])

  useEffect(() => startNativeValidationRelay(), [])
  useEffect(() => isNativeDesktopRuntime() && !window.__HIVEN_WEB_NATIVE_BRIDGE__ ? serveSettingsTasks() : undefined, [])
  useEffect(() => subscribeInstalledAppsChangedEvent(), [])

  const suppressNextLauncherMovePersistence = () => {
    launcherProgrammaticMoveRef.current = true
    if (launcherProgrammaticMoveResetRef.current !== undefined) {
      window.clearTimeout(launcherProgrammaticMoveResetRef.current)
    }
    launcherProgrammaticMoveResetRef.current = window.setTimeout(() => {
      launcherProgrammaticMoveRef.current = false
      launcherProgrammaticMoveResetRef.current = undefined
    }, 600)
  }

  useEffect(() => {
    let disposed = false
    let cleanupSettingsWatcher: (() => void) | undefined
    let cleanupPermissionWatcher: (() => void) | undefined
    let cleanupStartupPermissionWatcher: (() => void) | undefined

    initConfigDir().then(async (dir) => {
      if (dir) {
        const pluginDir = `${dir}/plugins/installed`
        const current = useAppStore.getState().settings.watchDirectory
        if (current === '~/.local/hiven/scripts') {
          useAppStore.getState().updateSetting('watchDirectory', pluginDir)
        }
      }
      if (hasTauriBridge()) {
        try {
          await loadInstalledPluginsFromStore()
        } catch (error) {
          console.error('[hiven] Failed to load plugins:', error)
        }
      }

      if (disposed) return
      refreshHostApplicationIndexOnStartup()
      // Warm on-screen window list in idle time so first Global Launcher open is snappy.
      prefetchDesktopWindowsOnStartup()
      void pruneUsageJournal({ maxAgeDays: 90, maxRows: 5000 })
      runPluginStartupHooks()
      cleanupStartupPermissionWatcher = setupStartupPermissionWatcher()
      try {
        initializePluginBackgrounds()
        cleanupSettingsWatcher = setupBackgroundSettingsWatcher()
        cleanupPermissionWatcher = setupBackgroundPermissionWatcher()
      } catch (error) {
        console.error('[hiven] Failed to initialize plugin backgrounds:', error)
      }
    })

    return () => {
      disposed = true
      cleanupSettingsWatcher?.()
      cleanupPermissionWatcher?.()
      cleanupStartupPermissionWatcher?.()
      void stopAllPluginBackgrounds()
    }
  }, [])

  useEffect(() => () => {
    if (launcherProgrammaticMoveResetRef.current !== undefined) {
      window.clearTimeout(launcherProgrammaticMoveResetRef.current)
    }
  }, [])

  useEffect(() => {
    const suppressProgrammaticMove = () => suppressNextLauncherMovePersistence()
    window.addEventListener(LAUNCHER_PROGRAMMATIC_MOVE_EVENT, suppressProgrammaticMove)
    return () => window.removeEventListener(LAUNCHER_PROGRAMMATIC_MOVE_EVENT, suppressProgrammaticMove)
  }, [])

  useEffect(() => isNativeDesktopRuntime() ? installGlobalPinnedLauncherHotkeys() : undefined, [])
  useEffect(() => isNativeDesktopRuntime() ? installPluginSurfaceShortcutHotkeys() : undefined, [])
  useEffect(() => isNativeDesktopRuntime() ? installClipboardImageSaveShortcuts() : undefined, [])
  useEffect(() => isNativeDesktopRuntime() ? installAppHotkeys() : undefined, [])
  useEffect(() => isNativeDesktopRuntime() ? installQuickEditorHotkeys() : undefined, [])
  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    return installPasteQueueHost()
  }, [])

  // Background clipboard age clock: first see = unknown baseline; real changes get known changedAt.
  // Prevents Global Launcher open from treating long-sitting clipboard as "just copied".
  // Shares the single host clipboard change ticker with plugin watchers (zero duplicate IPCs).
  useEffect(() => {
    if (window.__HIVEN_WEB_NATIVE_BRIDGE__) return
    let disposed = false
    const stopTracker = startClipboardAgeTracker(readClipboardTextForAgeTracker, {
      intervalMs: CLIPBOARD_AGE_TRACKER_INTERVAL_MS,
      subscribeTicker: subscribeClipboardChangeTicks,
    })
    syncClipboardTickerForeground()

    if (isNativeDesktopRuntime()) {
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => getCurrentWindow().isVisible())
        .then((visible) => {
          if (disposed) return
          if (visible) syncClipboardTickerForeground({ visible: true })
          else if (!nativeLauncherVisibleRef.current) syncClipboardTickerForeground({ visible: false })
        })
        .catch(() => undefined)
    }

    const unsubscribeStore = useAppStore.subscribe((state, previous) => {
      if (!previous.globalLauncherOpen && state.globalLauncherOpen) {
        syncClipboardTickerForeground({ wake: true })
      } else if (previous.globalLauncherOpen && !state.globalLauncherOpen) {
        if (isNativeDesktopRuntime()) nativeLauncherVisibleRef.current = false
        setClipboardTickerForeground(false)
      }
    })

    const onVisibilityChange = () => {
      if (document.hidden) {
        setClipboardTickerForeground(false)
      } else {
        syncClipboardTickerForeground({ wake: true })
      }
    }

    const onFocus = () => {
      if (useAppStore.getState().globalLauncherOpen) {
        syncClipboardTickerForeground({ visible: true, wake: true })
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', onFocus)
    return () => {
      disposed = true
      stopTracker()
      unsubscribeStore()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', onFocus)
      setClipboardTickerForeground(false)
    }
  }, [syncClipboardTickerForeground])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let disposed = false
    import('@tauri-apps/api/app')
      .then(async ({ setTheme }) => {
        if (disposed) return
        await setTheme(rawTheme === 'system' ? null : rawTheme)
      })
      .catch((error) => {
        console.warn('[hiven] Failed to sync native window theme:', error)
      })
    return () => {
      disposed = true
    }
  }, [rawTheme])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('set_tray_locale', { locale }))
      .catch(() => undefined)
  }, [locale])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let timer: number | null = null
    const stop = pluginRegistry.subscribe(() => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        void import('@tauri-apps/api/event')
          .then(({ emit }) => emit('hiven://plugins-changed', {}))
          .catch(() => undefined)
      }, 150)
    })
    return () => {
      stop()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let disposed = false
    let unlistenToggleHide: (() => void) | undefined
    let unlistenOpenSettings: (() => void) | undefined
    import('@tauri-apps/api/event')
      .then(async ({ listen }) => {
        const stopHide = await listen('hiven://launcher-toggle-hide', () => {
          useAppStore.getState().setGlobalLauncherOpen(false)
          syncClipboardTickerForeground({ visible: false })
        })
        const stopSettings = await listen('hiven://open-system-settings', () => {
          openLauncherHostSurfaceLocally('system-settings')
          syncClipboardTickerForeground({ visible: true, wake: true, afterPaint: true })
        })
        if (disposed) {
          stopHide()
          stopSettings()
          return
        }
        unlistenToggleHide = stopHide
        unlistenOpenSettings = stopSettings
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      unlistenToggleHide?.()
      unlistenOpenSettings?.()
    }
  }, [syncClipboardTickerForeground])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    import('@tauri-apps/api/event')
      .then(({ listen }) => listen('hiven://route-global-pinned-launcher-shortcut', () => {
        void routeGlobalPinnedLauncherShortcut()
      }))
      .then((cleanup) => {
        if (disposed) cleanup()
        else unlisten = cleanup
      })
      .catch((error) => {
        console.warn('[hiven] Failed to listen for global launcher route event:', error)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    const openLauncher = (nativeEvent?: unknown) => {
      if (nativeEvent) {
        // Cancel any stale blur-close from a prior unfocused state and shield
        // briefly against transient macOS panel focus jitter right after show.
        suppressStandaloneLauncherBlur(LAUNCHER_SHOW_BLUR_GRACE_MS)
      }
      const eventReceivedAt = launcherPerfNow()
      // Correlates all frontend samples for this open in launcher-perf.ndjson.
      beginLauncherPerfOpenSession({ trigger: 'hiven://launcher-open' })
      ;(window as unknown as { __hivenLauncherOpenT0?: number }).__hivenLauncherOpenT0 = eventReceivedAt
      // Open the store *synchronously*. Awaiting rehydrate first left the panel
      // visible with no mounted search input, so native first-responder could not
      // land on a real caret until the user clicked.
      // Paste temporarily hides the native window without closing the React
      // host. A normal hotkey open still starts a fresh search session. Reset
      // synchronously before delivering any explicitly pending new target.
      window.dispatchEvent(new CustomEvent(LAUNCHER_NEW_SESSION_EVENT))
      const pendingHostSurfaceTarget = consumePendingLauncherHostSurfaceOpen()
      if (pendingHostSurfaceTarget) {
        openLauncherHostSurfaceRequestLocally(pendingHostSurfaceTarget)
      } else {
        const pendingSurfaceTarget = consumePendingPluginSurfaceOpenTarget()
        if (pendingSurfaceTarget) {
          openLauncherHostedPluginSurface(pendingSurfaceTarget)
        } else {
          useAppStore.getState().openGlobalLauncherOverlay()
        }
      }
      logLauncherPerfDuration('open:event-to-store-open', eventReceivedAt)
      if (nativeEvent) {
        syncClipboardTickerForeground({ visible: true, wake: true, afterPaint: true })
      }

      const rehydrateAfterOpen = async () => {
        // Throttle rehydrate: full persist.rehydrate() mid-open can re-render the
        // panel during first paint (p50 ~24ms, sometimes 70ms+). Settings rarely
        // change between rapid open/close; position restore still uses live store.
        const rehydrateStartedAt = launcherPerfNow()
        const didRehydrate = await rehydratePersistedAppState()
        logLauncherPerfDuration('open:rehydrate', rehydrateStartedAt, {
          skipped: !didRehydrate,
        })
        if (!isNativeDesktopRuntime()) return
        const settings = useAppStore.getState().settings
        const saved = settings.globalLauncherWindowPositionSource === 'drag'
          ? settings.globalLauncherWindowPosition
          : undefined
        if (!saved || !isLauncherPositionFresh(saved)) return
        try {
          suppressNextLauncherMovePersistence()
          await setCurrentLauncherWindowPosition({ x: saved.x, y: saved.y })
        } catch (error) {
          console.warn('[hiven] Failed to restore launcher window position:', error)
        }
      }
      runAfterLauncherFirstPaint(() => void rehydrateAfterOpen())
    }
    openLauncher()

    if (!isNativeDesktopRuntime()) return
    let disposed = false
    let unlistenOpen: (() => void) | undefined
    let unlistenRefocus: (() => void) | undefined
    import('@tauri-apps/api/event')
      .then(async ({ listen }) => {
        const stopOpen = await listen('hiven://launcher-open', openLauncher)
        const stopRefocus = await listen('hiven://launcher-refocus', (event) => {
          // A page can outlive the search it came from; never return to an empty window.
          if (!useAppStore.getState().globalLauncherOpen) {
            openLauncher(event)
            return
          }
          suppressStandaloneLauncherBlur(LAUNCHER_SHOW_BLUR_GRACE_MS)
          syncClipboardTickerForeground({ visible: true, wake: true, afterPaint: true })
        })
        if (disposed) {
          stopOpen()
          stopRefocus()
          return
        }
        unlistenOpen = stopOpen
        unlistenRefocus = stopRefocus
      })
      .catch((error) => {
        console.warn('[hiven] Failed to listen for launcher open event:', error)
      })
    return () => {
      disposed = true
      unlistenOpen?.()
      unlistenRefocus?.()
    }
  }, [syncClipboardTickerForeground])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    import('@tauri-apps/api/event')
      .then(({ listen }) => listen(LAUNCHER_HOST_SURFACE_OPEN_EVENT, (event) => {
        if (isLauncherHostSurfaceOpenRequest(event.payload)) {
          openLauncherHostSurfaceRequestLocally(event.payload)
          syncClipboardTickerForeground({ visible: true, wake: true, afterPaint: true })
          return
        }
        if (isLauncherHostSurfaceTarget(event.payload)) {
          openLauncherHostSurfaceLocally(event.payload)
          syncClipboardTickerForeground({ visible: true, wake: true, afterPaint: true })
        }
      }))
      .then((cleanup) => {
        if (disposed) cleanup()
        else unlisten = cleanup
      })
      .catch((error) => {
        console.warn('[hiven] Failed to listen for launcher host surface open event:', error)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [syncClipboardTickerForeground])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    import('@tauri-apps/api/event')
      .then(({ listen }) => listen('hiven://open-plugin-surface', (event) => {
        if (!isPluginSurfaceOpenTarget(event.payload)) return
        openLauncherHostedPluginSurface(event.payload)
        syncClipboardTickerForeground({ visible: true, wake: true, afterPaint: true })
      }))
      .then((cleanup) => {
        if (disposed) cleanup()
        else unlisten = cleanup
      })
      .catch((error) => {
        console.warn('[hiven] Failed to listen for plugin surface open event:', error)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [syncClipboardTickerForeground])

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    let moveThrottleTimer: ReturnType<typeof setTimeout> | undefined
    let lastMovePayload: unknown = null

    onCurrentLauncherWindowMoved(async (position, { toLogical }) => {
      if (!claimLauncherUserDragMove()) return
      if (launcherProgrammaticMoveRef.current) {
        launcherProgrammaticMoveRef.current = false
        if (launcherProgrammaticMoveResetRef.current !== undefined) {
          window.clearTimeout(launcherProgrammaticMoveResetRef.current)
          launcherProgrammaticMoveResetRef.current = undefined
        }
        return
      }

      lastMovePayload = position
      if (moveThrottleTimer !== undefined) return
      moveThrottleTimer = setTimeout(async () => {
        moveThrottleTimer = undefined
        const pos = lastMovePayload as LauncherWindowMovedPosition | null
        if (!pos) return
        try {
          const logicalPosition = await toLogical(pos)
          useAppStore.getState().updateSetting('globalLauncherWindowPosition', {
            x: logicalPosition.x,
            y: logicalPosition.y,
            lastDraggedAt: Date.now(),
            screenWidth: window.screen.width,
            screenHeight: window.screen.height,
          })
          useAppStore.getState().updateSetting('globalLauncherWindowPositionSource', 'drag')
        } catch (error) {
          console.warn('[hiven] Failed to persist launcher window position:', error)
        }
      }, 150)
    })
      .then((cleanup) => {
        if (disposed) cleanup()
        else unlisten = cleanup
      })
      .catch((error) => {
        console.warn('[hiven] Failed to listen for launcher movement:', error)
      })
    return () => {
      disposed = true
      unlisten?.()
      if (moveThrottleTimer !== undefined) clearTimeout(moveThrottleTimer)
    }
  }, [])

  useEffect(() => {
    const handleLauncherWheel = (event: WheelEvent) => {
      // Monaco editor manages its own scrolling — never intercept wheel events
      // inside an editor instance (capture-phase stopPropagation would block it).
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.monaco-editor')) return

      if (shouldAllowLauncherListWheel(event)) {
        event.stopPropagation()
        return
      }
      event.preventDefault()
      event.stopPropagation()
    }

    window.addEventListener('wheel', handleLauncherWheel, { passive: false, capture: true })
    return () => window.removeEventListener('wheel', handleLauncherWheel, true)
  }, [])

  useEffect(() => {
    syncDocumentTheme(theme)
  }, [theme])

  return (
    <div className="flux-spatial-shell launcher-window-shell" data-theme={theme} data-launcher-position={launcherWindowPosition ? 'stored' : 'default'} style={{ fontSize }}>
      <GlobalLauncherHost />
      <PluginSettingsDialog />
      <ToastContainer />
    </div>
  )
}

function shouldAllowLauncherListWheel(event: WheelEvent) {
  const target = event.target instanceof Element ? event.target : null
  if (!target) return false

  // Plugin surfaces / data grids own their own 2D scrolling (incl. trackpad pan-x).
  // Do not block deltaX here — that was preventing horizontal table scroll.
  if (
    target.closest(
      '.global-launcher-body--surface, [data-launcher-scrollable], [role="grid"], .rdg, .csv-tools-surface, .hiven-ui-select-positioner',
    )
  ) {
    return true
  }

  // Result list: only vertical list scroll; ignore primarily-horizontal gestures.
  if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return false
  return findLauncherWheelScroller(target, event.deltaY, event.deltaX) !== null
}

function findLauncherWheelScroller(
  target: Element | null,
  deltaY: number,
  deltaX = 0,
): HTMLElement | null {
  const launcherBody = target?.closest('.global-launcher-body') as HTMLElement | null
  let candidate = target instanceof HTMLElement ? target : target?.parentElement ?? null
  while (candidate) {
    const isExplicitLauncherScroller = candidate.matches(
      '[data-launcher-scrollable], .global-launcher-body, .hiven-ui-select-positioner, .hiven-ui-menu-scroll-viewport',
    )
    const isNestedLauncherScroller = launcherBody?.contains(candidate) ?? false
    if (
      (isExplicitLauncherScroller || isNestedLauncherScroller) &&
      canScrollLauncherElement(candidate, deltaY, deltaX)
    ) {
      return candidate
    }
    if (candidate === launcherBody) return null
    candidate = candidate.parentElement
  }
  return null
}

function canScrollLauncherElement(element: HTMLElement, deltaY: number, deltaX = 0) {
  const preferX = Math.abs(deltaX) > Math.abs(deltaY)
  if (preferX) {
    if (element.scrollWidth <= element.clientWidth + 1) return false
    if (deltaX < 0) return element.scrollLeft > 0
    if (deltaX > 0) return element.scrollLeft + element.clientWidth < element.scrollWidth - 1
    return true
  }
  if (element.scrollHeight <= element.clientHeight + 1) return false
  if (deltaY < 0) return element.scrollTop > 0
  if (deltaY > 0) return element.scrollTop + element.clientHeight < element.scrollHeight - 1
  return true
}

/** Skip rehydrate if we already did one this recently (open-path hot loop). */
const REHYDRATE_MIN_INTERVAL_MS = 3_000
let lastPersistedRehydrateAt = 0

function runAfterLauncherFirstPaint(run: () => void): void {
  // Run in the next task after the first render opportunity. A second rAF can
  // be throttled for ~500ms while a hidden WKWebView becomes visible.
  requestAnimationFrame(() => window.setTimeout(run, 0))
}

/** @returns true when rehydrate actually ran */
async function rehydratePersistedAppState(): Promise<boolean> {
  const now = Date.now()
  if (now - lastPersistedRehydrateAt < REHYDRATE_MIN_INTERVAL_MS) {
    return false
  }
  lastPersistedRehydrateAt = now
  try {
    await useAppStore.persist.rehydrate()
    return true
  } catch (error) {
    console.warn('[hiven] Failed to rehydrate persisted settings:', error)
    return false
  }
}

const LAUNCHER_POSITION_TTL_MS = 2 * 60 * 1000

function isLauncherPositionFresh(position: GlobalLauncherPosition): boolean {
  if (position.lastDraggedAt == null) return false
  if (Date.now() - position.lastDraggedAt >= LAUNCHER_POSITION_TTL_MS) return false
  if (
    position.screenWidth != null &&
    position.screenHeight != null &&
    (position.screenWidth !== window.screen.width || position.screenHeight !== window.screen.height)
  ) {
    return false
  }
  return true
}
