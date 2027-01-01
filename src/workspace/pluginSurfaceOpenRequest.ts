import { useAppStore, type PluginSurfaceOpenTarget } from '../store'
import { showLauncherWindow } from './windowManager/launcherWindow'
import { LAUNCHER_WINDOW_LABEL } from './windowManager/windowLabels'
import { isNativeDesktopRuntime } from '../utils/runtimeEnv'
import { openPluginPageWindow, opensAsPageWindow } from './pluginPageWindow'
import {
  focusKeptPluginSurfaceWindow,
  getPluginSurfaceShortcutPresentation,
  showPluginSurfaceWindow,
} from './windowManager/pluginSurfaceWindows'

const PENDING_OPEN_KEY = 'hiven-plugin-surface-open-request'
const MAX_PENDING_AGE_MS = 30_000

type PendingOpenRequest = {
  target: PluginSurfaceOpenTarget
  createdAt: number
  nonce: string
}

export function writePendingPluginSurfaceOpenTarget(target: PluginSurfaceOpenTarget): void {
  try {
    localStorage.setItem(PENDING_OPEN_KEY, JSON.stringify({
      target,
      createdAt: Date.now(),
      nonce: `${Date.now()}:${Math.random().toString(36).slice(2)}`,
    } satisfies PendingOpenRequest))
  } catch (error) {
    console.warn('[hiven] Failed to persist plugin surface open request:', error)
  }
}

export function consumePendingPluginSurfaceOpenTarget(): PluginSurfaceOpenTarget | null {
  try {
    const raw = localStorage.getItem(PENDING_OPEN_KEY)
    if (!raw) return null
    localStorage.removeItem(PENDING_OPEN_KEY)
    const parsed = JSON.parse(raw) as Partial<PendingOpenRequest>
    if (!parsed.target || typeof parsed.createdAt !== 'number') return null
    if (Date.now() - parsed.createdAt > MAX_PENDING_AGE_MS) return null
    if (!isPluginSurfaceOpenTarget(parsed.target)) return null
    return parsed.target
  } catch (error) {
    console.warn('[hiven] Failed to consume plugin surface open request:', error)
    return null
  }
}

export function clearPendingPluginSurfaceOpenTarget(): void {
  try {
    localStorage.removeItem(PENDING_OPEN_KEY)
  } catch {
    // Ignore storage failures; launcher-local delivery already has the request.
  }
}

/**
 * Explicitly host a surface inside the launcher window (tool-shell / 压栈).
 * Use for products that intentionally stay in-launcher (e.g. text-diff from command).
 * Surfaces with entry.shortcutPresentation === 'window' should NOT use this.
 */
export function openLauncherHostedPluginSurface(target: PluginSurfaceOpenTarget): void {
  clearPendingPluginSurfaceOpenTarget()
  const host = () => {
    useAppStore.getState().openPluginSurfaceTool(target)
    useAppStore.getState().openGlobalLauncherOverlay()
  }
  if (opensAsPageWindow(target) && isNativeDesktopRuntime()) {
    void openPluginPageWindow(target).then((opened) => { if (!opened) host() })
    return
  }
  host()
}

/**
 * Open a surface for tools/shortcuts. Honors shortcutPresentation:
 * - 'window' → independent plugin-surface window (never stack on launcher)
 * - 'launcher' (default) → launcher tool-shell
 */
export async function requestOpenPluginSurfaceTool(target: PluginSurfaceOpenTarget): Promise<void> {
  if (getPluginSurfaceShortcutPresentation(target) === 'window') {
    clearPendingPluginSurfaceOpenTarget()
    // Desktop: independent plugin-surface window.
    // Browser / non-Tauri: window open is a no-op — fall back to launcher tool-shell.
    if (isNativeDesktopRuntime()) {
      await showPluginSurfaceWindow(target)
      return
    }
    openLauncherHostedPluginSurface(target)
    return
  }

  // A tool the user moved into its own window stays the one place to use it.
  // New material still opens in the launcher and leaves that window untouched.
  if (!target.initialText?.trim() && await focusKeptPluginSurfaceWindow(target)) return

  if (await openPluginPageWindow(target)) return

  writePendingPluginSurfaceOpenTarget(target)
  const inLauncherWindow = typeof window !== 'undefined'
    && new URLSearchParams(window.location.search).get('window') === 'launcher'
  if (!isNativeDesktopRuntime() || (inLauncherWindow && useAppStore.getState().globalLauncherOpen)) {
    openLauncherHostedPluginSurface(target)
    return
  }

  // The launcher lifecycle applies the target's initial geometry after it owns
  // the surface. Resizing here can race a newer open or a user-sized tool.
  await showLauncherWindow()
  try {
    const { emitTo } = await import('@tauri-apps/api/event')
    await emitTo(LAUNCHER_WINDOW_LABEL, 'hiven://open-plugin-surface', target)
  } catch (error) {
    console.warn('[hiven] Failed to emit plugin surface open request:', error)
  }
}

export function isPluginSurfaceOpenTarget(value: unknown): value is PluginSurfaceOpenTarget {
  if (!value || typeof value !== 'object') return false
  const target = value as Partial<PluginSurfaceOpenTarget>
  return (
    (target.source === 'builtin' || target.source === 'installed' || target.source === 'dev') &&
    typeof target.pluginId === 'string' &&
    target.pluginId.length > 0 &&
    typeof target.surfaceId === 'string' &&
    target.surfaceId.length > 0
  )
}
