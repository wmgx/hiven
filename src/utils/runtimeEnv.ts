/**
 * Canonical runtime environment detection (zero dependencies).
 *
 * - `hasTauriBridge()`: true whenever `__TAURI_INTERNALS__` is installed
 *   (both native Tauri desktop windows and web validation tabs connected to
 *   the desktop validation relay).
 * - `isNativeDesktopRuntime()`: true strictly inside native Tauri OS windows
 *   (excludes web validation relay tabs where OS window controls do not exist).
 */

export function hasTauriBridge(): boolean {
  const winHasBridge = typeof window !== 'undefined'
    && Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  const globalHasBridge = typeof globalThis !== 'undefined'
    && Boolean((globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  return winHasBridge || globalHasBridge
}

export function isNativeDesktopRuntime(): boolean {
  return typeof window !== 'undefined'
    && hasTauriBridge()
    && !window.__HIVEN_WEB_NATIVE_BRIDGE__
}
