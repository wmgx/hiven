import { invoke } from '@tauri-apps/api/core'
import type { LauncherHostSurfaceTarget } from '../store'
import { isNativeDesktopRuntime } from '../utils/runtimeEnv'

export type SettingsTab = 'settings' | 'ai' | 'plugins'

export function settingsTabFor(target: LauncherHostSurfaceTarget): SettingsTab | null {
  if (target === 'quick-editor') return null
  return target === 'system-plugins' ? 'plugins' : target === 'system-ai-settings' ? 'ai' : 'settings'
}

/** Settings the user moved out of the launcher with ⌘D. */
export function isSettingsWindow(): boolean {
  return typeof window !== 'undefined' && new URLSearchParams(window.location?.search ?? '').get('window') === 'settings'
}

export function canOpenSettingsWindow(): boolean {
  return isNativeDesktopRuntime() && !window.__HIVEN_WEB_NATIVE_BRIDGE__ && !isSettingsWindow()
}

export async function showSettingsWindow(tab: SettingsTab): Promise<void> {
  await invoke('show_settings_window', { tab })
}

/** False when there is no settings window, so settings open in the launcher. */
export async function focusSettingsWindow(tab: SettingsTab): Promise<boolean> {
  return canOpenSettingsWindow() && await invoke<boolean>('focus_settings_window', { tab })
}

// Text that only exists on screen until it is saved; a new window would lose it.
const drafts = new Set<symbol>()

export function holdSettingsDraft(): () => void {
  const draft = Symbol('settings-draft')
  drafts.add(draft)
  return () => { drafts.delete(draft) }
}

export function hasSettingsDraft(): boolean {
  return drafts.size > 0
}
