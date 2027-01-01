import { useCallback, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'

type Input = {
  presentation: 'global-launcher' | 'plugin-surface-window' | 'editor-panel'
  onKept?: () => void
}

/** ⌘D: the page already has its own window; keep that window until the user closes it. */
export function usePluginOwnWindow({ presentation, onKept }: Input) {
  // Kept for this showing only; hiding the window restores the default.
  const keptRef = useRef(false)
  const isKept = useCallback(() => keptRef.current, [])
  const onHidden = useCallback(() => { keptRef.current = false }, [])

  const keep = (options: { isCurrent: () => boolean; notify: (key: string, level: 'info' | 'success') => void }) => {
    if (!options.isCurrent()) return
    if (presentation !== 'plugin-surface-window') {
      options.notify('palette.surfaceWindowUnsupported', 'info')
      return
    }
    if (keptRef.current) return
    void invoke('keep_plugin_surface_window_open').then(() => {
      if (!options.isCurrent()) return
      keptRef.current = true
      onKept?.()
      options.notify('palette.surfaceWindowKept', 'success')
    }).catch((error) => console.warn('[hiven] Could not keep the plugin window open:', error))
  }

  return { isKept, onHidden, keep }
}
