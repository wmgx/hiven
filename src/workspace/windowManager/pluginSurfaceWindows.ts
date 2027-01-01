import type { PluginSurfaceOpenTarget } from '../../store'
import {
  focusKeptPluginSurfaceWindow,
  getPluginSurfaceShortcutPresentation,
  pluginSurfaceInstanceId,
  pluginSurfaceWindowLabel,
  requestHidePluginSurfaceWindow,
  requestOpenPluginSurfaceWindow,
  type PluginSurfaceWindowOpenOptions,
} from '../pluginSurfaceWindows'

export {
  focusKeptPluginSurfaceWindow,
  getPluginSurfaceShortcutPresentation,
  pluginSurfaceInstanceId,
  pluginSurfaceWindowLabel,
}

export async function showPluginSurfaceWindow(target: PluginSurfaceOpenTarget, options?: PluginSurfaceWindowOpenOptions): Promise<void> {
  await requestOpenPluginSurfaceWindow(target, options)
}

export async function hidePluginSurfaceWindow(target: PluginSurfaceOpenTarget): Promise<void> {
  await requestHidePluginSurfaceWindow(target)
}

export async function hideCurrentPluginSurfaceWindow(): Promise<void> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().hide()
}
