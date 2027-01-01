import { invoke } from '@tauri-apps/api/core'
import { isNativeDesktopRuntime } from '../../utils/runtimeEnv'

export const QUICK_EDITOR_WINDOW_LABEL = 'quick-editor'

export async function showQuickEditorWindow(): Promise<void> {
  if (!isNativeDesktopRuntime()) return
  await invoke('show_quick_editor_window')
}

export async function closeQuickEditorWindow(): Promise<void> {
  if (!isNativeDesktopRuntime()) return
  await invoke('close_quick_editor_window')
}

export function isQuickEditorDetachedWindow(): boolean {
  return new URLSearchParams(window.location.search).get('window') === 'quick-editor'
}

export async function isQuickEditorWindowOpen(options: { throwOnError?: boolean } = {}): Promise<boolean> {
  if (!isNativeDesktopRuntime()) return false
  try {
    const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow')
    const window = await WebviewWindow.getByLabel(QUICK_EDITOR_WINDOW_LABEL)
    return window != null
  } catch (error) {
    console.warn('[hiven] Failed to probe quick editor window:', error)
    if (options.throwOnError) throw error
    return false
  }
}
