export {}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<T>
      [key: string]: unknown
    }
    __HIVEN_WEB_NATIVE_BRIDGE__?: boolean
  }
}
