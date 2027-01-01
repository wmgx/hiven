/**
 * Host external URL router.
 *
 * Routes built-in schemes (http/https/mailto/tel) through Tauri shell.open with
 * native open_system_url fallback, and routes plugin-registered custom schemes
 * through open_system_url without widening the Tauri shell scope.
 */

export async function openExternalUrl(url: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  const target = url.trim()
  if (!target) return

  const { routeHostOpenUrl, canHostOpenUrl, extractUrlScheme } = await import('./urlSchemeRegistry')
  if (signal?.aborted) return
  const route = routeHostOpenUrl(target)
  const scheme = extractUrlScheme(target)

  if (route === 'deny') {
    throw new Error(
      `URL scheme not allowed by host (register via plugin urlSchemes): ${scheme ?? '(none)'}`,
    )
  }

  if (route === 'shell-open') {
    try {
      const { open } = await import('@tauri-apps/plugin-shell')
      if (signal?.aborted) return
      await open(target)
      return
    } catch (error) {
      if (signal?.aborted) return
      console.warn('[hiven:openExternalUrl] shell.open failed, try open_system_url', {
        scheme,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (route === 'system-url' || route === 'shell-open') {
    if (!canHostOpenUrl(target) && route === 'system-url') {
      throw new Error(`URL scheme not registered: ${scheme}`)
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      if (signal?.aborted) return
      await invoke('open_system_url', { url: target })
      return
    } catch (error) {
      if (signal?.aborted) return
      console.warn('[hiven:openExternalUrl] open_system_url failed', {
        scheme,
        message: error instanceof Error ? error.message : String(error),
      })
      if (route === 'system-url') throw error
    }
  }

  if (signal?.aborted) return
  window.open(target, '_blank')
}
