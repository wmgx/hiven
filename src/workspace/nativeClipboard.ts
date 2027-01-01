/**
 * Desktop-safe clipboard reads.
 *
 * WKWebView shows a floating English "Paste" chip when JS calls
 * `navigator.clipboard.readText()` / `.read()` without a user gesture.
 * Native IPC skips concealed/transient content before returning any text.
 * Never fall back to a web read on native failure: that could expose secrets
 * or show a WebKit permission chip during background polling.
 */

import { hasTauriBridge } from '../utils/runtimeEnv'

export function isTauriClipboardRuntime(): boolean {
  return hasTauriBridge()
}

// Native commands serialize macOS pasteboard access with WebKit on the main thread.
export async function writeText(text: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  const { invoke } = await import('@tauri-apps/api/core')
  if (signal?.aborted) return
  await invoke('clipboard_write_text', { text })
}

/** Native history-only suppression; no web fallback can uphold this contract. */
export async function writeTextWithoutHistory(text: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  if (!isTauriClipboardRuntime()) throw new Error('History-preserving copy requires native clipboard')
  const { invoke } = await import('@tauri-apps/api/core')
  if (signal?.aborted) return
  await invoke('clipboard_write_text', { text, recordInHistory: false })
}

export async function readHistoryClipboardText(): Promise<string> {
  if (!isTauriClipboardRuntime()) return readNativeClipboardText()
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return (await invoke<string>('clipboard_read_history_text')) ?? ''
  } catch {
    return ''
  }
}

export type NativePublicImagePng = {
  dataUrl: string
  width: number
  height: number
  hash: string
  changeCount?: number | null
}

/**
 * Fast native PNG clipboard snapshot for the launcher hint bar.
 * Returns:
 * - `NativePublicImagePng` when a valid public clipboard image was read natively
 * - `null` when native confirmed there is no public clipboard image
 * - `undefined` when the command is unavailable (web / sandbox / older host) so callers fall back to `readImage()`
 */
export async function readNativePublicImagePng(): Promise<NativePublicImagePng | null | undefined> {
  if (!isTauriClipboardRuntime()) return undefined
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const result = await invoke<NativePublicImagePng | null>('clipboard_read_public_image_png')
    if (result === null) return null
    if (
      result
      && typeof result.dataUrl === 'string'
      && typeof result.width === 'number'
      && typeof result.height === 'number'
      && typeof result.hash === 'string'
    ) {
      return result
    }
    return undefined
  } catch {
    return undefined
  }
}

export async function readImage(beforeRead?: () => void): Promise<import('@tauri-apps/api/image').Image> {
  const { invoke } = await import('@tauri-apps/api/core')
  const { Image } = await import('@tauri-apps/api/image')
  beforeRead?.()
  return new Image(await invoke<number>('clipboard_read_image'))
}

export async function writeImage(image: import('@tauri-apps/api/image').Image, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  const { invoke } = await import('@tauri-apps/api/core')
  if (signal?.aborted) return
  await invoke('clipboard_write_image', { image: image.rid })
}

export async function readNativeClipboardChangeCount(): Promise<number | null> {
  if (!isTauriClipboardRuntime()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const count = await invoke<number | null>('clipboard_change_count')
    return typeof count === 'number' ? count : null
  } catch {
    return null
  }
}

export async function readNativeClipboardText(beforeRead?: () => void): Promise<string> {
  if (isTauriClipboardRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      beforeRead?.()
      return (await invoke<string>('clipboard_read_public_text')) ?? ''
    } catch {
      return ''
    }
  }

  try {
    beforeRead?.()
    return (await navigator.clipboard.readText()) ?? ''
  } catch {
    return ''
  }
}
