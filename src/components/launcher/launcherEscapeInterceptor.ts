import { useEffect } from 'react'

/**
 * Generic escape takeover protocol for launcher-hosted pages.
 *
 * Pages and nested views register interceptors onto a LIFO stack.
 * The host escape chain consults from top to bottom after the IME check;
 * returning `true` means the interceptor owns this Escape press and stops
 * propagation to outer interceptors and the default host chain.
 */
export type LauncherEscapeInterceptor = (event: KeyboardEvent) => boolean

const interceptors: LauncherEscapeInterceptor[] = []

export function runLauncherEscapeInterceptor(event: KeyboardEvent): boolean {
  for (let i = interceptors.length - 1; i >= 0; i--) {
    if (interceptors[i](event)) return true
  }
  return false
}

/** Register while mounted (LIFO stack). Pass `null` to skip registration (e.g. wrong host). */
export function useLauncherEscapeInterceptor(handler: LauncherEscapeInterceptor | null) {
  useEffect(() => {
    if (!handler) return
    interceptors.push(handler)
    return () => {
      const index = interceptors.lastIndexOf(handler)
      if (index >= 0) interceptors.splice(index, 1)
    }
  }, [handler])
}
