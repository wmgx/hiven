import { useCallback, useLayoutEffect, type RefObject } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useAppStore } from '../../store'

/** Transparent gutter around the panel, the same one the launcher window has. */
const GUTTER = 24

/** Command pages size their window to their content, as they do inside the launcher. */
export function usePluginPageFit(frameRef: RefObject<HTMLElement | null>, enabled: boolean, contentKey: unknown) {
  const userHeight = useAppStore((state) => state.settings.globalLauncherCommandHeight)
  const fit = useCallback(async () => {
    const frame = frameRef.current
    if (!enabled || !frame) return
    // Hidden windows get no resize callbacks; reading the box forces their layout.
    const height = Math.ceil(frame.getBoundingClientRect().height) + GUTTER
    await invoke('fit_plugin_page_window', { height })
      .catch((error) => console.warn('[hiven] Could not fit the plugin page window:', error))
  }, [enabled, frameRef])

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!enabled || !frame) return
    void fit()
    const observer = new ResizeObserver(() => { void fit() })
    observer.observe(frame)
    return () => observer.disconnect()
  }, [contentKey, enabled, fit, frameRef])

  return { fit, frameStyle: enabled && userHeight ? { height: userHeight - GUTTER } : undefined }
}
