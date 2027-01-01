import { invoke } from '@tauri-apps/api/core'
import type { PluginSurfaceOpenTarget } from '../store'
import { isNativeDesktopRuntime } from '../utils/runtimeEnv'
import { suppressStandaloneLauncherBlur } from './launcherBlurGuard'
import { logLauncherPerfDuration, launcherPerfNow } from './launcher/perf'
import { pluginRegistry } from './pluginRegistry'
import { focusKeptPluginSurfaceWindow, getPluginSurfaceShortcutPresentation, pluginSurfaceWindowLabel, requestOpenPluginSurfaceWindow } from './pluginSurfaceWindows'

/** A page that has not rendered by then opens inside the launcher instead. */
const FIRST_LOAD_TIMEOUT_MS = 4_000
/** A loaded page may be asking the user something; show it rather than wait. */
const RELOAD_TIMEOUT_MS = 400
const READY_POLL_MS = 40
/** After a failed load, that page goes straight to the launcher for a while instead of waiting again. */
const FALLBACK_MS = 30_000
const hostedUntil = new Map<string, number>()

function resolveSurface(target: PluginSurfaceOpenTarget) {
  return pluginRegistry.getPluginDefinition(target.pluginId, target.source)?.ui?.surfaces
    ?.find((item) => item.id === target.surfaceId)
}

/** Every plugin page does, except surfaces that always open as a separate tool window. */
export function opensAsPageWindow(target: PluginSurfaceOpenTarget): boolean {
  return Boolean(resolveSurface(target)) && getPluginSurfaceShortcutPresentation(target) !== 'window'
}

/**
 * Open a plugin page in its own window, exactly where the launcher is.
 * False when the caller should host the page inside the launcher instead.
 */
export async function openPluginPageWindow(
  target: PluginSurfaceOpenTarget,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  if (!opensAsPageWindow(target) || !isNativeDesktopRuntime() || window.__HIVEN_WEB_NATIVE_BRIDGE__) return false
  const label = pluginSurfaceWindowLabel(target)
  if (Date.now() < (hostedUntil.get(label) ?? 0)) return false
  const surface = resolveSurface(target)
  if (!surface) return false

  const startedAt = launcherPerfNow()
  const identity = { source: target.source, pluginId: target.pluginId, surfaceId: target.surfaceId }
  const hasMaterial = Boolean(target.initialText?.trim())
  let created = false
  try {
    const state = await invoke<'none' | 'ready' | 'kept'>('plugin_page_window_state', identity)
    // New material never replaces a page the user kept open.
    if (state === 'kept') return hasMaterial ? false : await focusKeptPluginSurfaceWindow(target)
    created = state === 'none'
    if (created || hasMaterial) {
      const { id } = await invoke<{ id: string }>('plugin_surface_handoff_begin', {
        label, initialText: target.initialText ?? '',
      })
      const cancel = () => invoke<string>('plugin_surface_handoff_cancel', { label, id })
      let status: string
      try {
        if (created) {
          await invoke('prepare_plugin_page_window', {
            ...identity, title: surface.title, resizable: surface.shell?.resizable === true,
          })
        }
        status = await waitUntilSettled(label, id, created ? FIRST_LOAD_TIMEOUT_MS : RELOAD_TIMEOUT_MS, isCurrent)
      } catch (error) {
        await cancel().catch(() => undefined)
        throw error
      }
      if (!isCurrent()) {
        await cancel().catch(() => undefined)
        await hide(identity)
        return true
      }
      if (created && status !== 'accepted' && await cancel() !== 'accepted') {
        hostedUntil.set(label, Date.now() + FALLBACK_MS)
        await hide(identity)
        logLauncherPerfDuration('plugin-page.open', startedAt, { kind: 'latency', pluginId: target.pluginId, status: `fallback:${status}` })
        return false
      }
    }
    if (!isCurrent()) return true
    // The launcher blurs because its own page takes over, not because the user left.
    suppressStandaloneLauncherBlur(2_000)
    await invoke('show_plugin_page_window', { ...identity, fitContent: surface.shell?.mode === 'command' })
    logLauncherPerfDuration('plugin-page.open', startedAt, {
      kind: 'latency', pluginId: target.pluginId, via: created ? 'first-load' : hasMaterial ? 'reload' : 'resume',
    })
    return true
  } catch (error) {
    console.warn('[hiven] Could not open the plugin page in its own window:', error)
    hostedUntil.set(label, Date.now() + FALLBACK_MS)
    if (created) await hide(identity)
    return false
  }
}

/** Bring this plugin window back after the launcher could not take over from it. */
export async function reshowCurrentPluginWindow(target: PluginSurfaceOpenTarget): Promise<void> {
  if (!opensAsPageWindow(target)) return requestOpenPluginSurfaceWindow(target)
  await invoke('show_plugin_page_window', {
    source: target.source, pluginId: target.pluginId, surfaceId: target.surfaceId, fitContent: true,
  })
}

async function hide(identity: { source: string; pluginId: string; surfaceId: string }): Promise<void> {
  await invoke('hide_plugin_surface_window', identity).catch(() => undefined)
}

async function waitUntilSettled(label: string, id: string, timeoutMs: number, isCurrent: () => boolean): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const status = await invoke<string>('plugin_surface_handoff_status', { label, id })
    if (status !== 'pending' || !isCurrent() || Date.now() >= deadline) return status
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS))
  }
}
