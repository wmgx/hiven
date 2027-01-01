import type { GlobalPinnedLauncherShortcut } from '../store'

/**
 * Normalize an accelerator string for Tauri's global-shortcut plugin
 * (`Cmd` -> `Command`).
 */
export function normalizeTauriAccelerator(accelerator: string): string {
  return accelerator.trim().replace(/\bCmd\b/g, 'Command')
}

export function shortcutIdentity(shortcut: GlobalPinnedLauncherShortcut | undefined | null): string {
  if (!shortcut) return 'disabled'
  if (shortcut.kind === 'accelerator') return `${shortcut.kind}:${shortcut.accelerator}`
  if (shortcut.kind === 'double-modifier') return `${shortcut.kind}:${shortcut.modifier}`
  return shortcut.kind
}

export function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create a single-lane async queue that serializes shortcut registration work
 * even if an earlier task rejected.
 */
export function createSerialTaskQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.catch(() => undefined).then(work)
    tail = next.then(() => undefined, () => undefined)
    return next
  }
}
