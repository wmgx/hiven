import { useEffect } from 'react'
import { hasTauriBridge } from '../utils/runtimeEnv'
import { loadInstalledPluginsFromStore } from './pluginRuntime'
import { usePluginStore } from './pluginStore'

/** Load installed plugins in a window of its own and follow the launcher's changes. */
export function useSyncedPlugins(): void {
  useEffect(() => {
    if (!hasTauriBridge()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const load = async (rehydrate = false) => {
      try {
        if (rehydrate) await usePluginStore.persist.rehydrate()
        if (!disposed) await loadInstalledPluginsFromStore()
      } catch (error) {
        console.error('[hiven] Failed to load plugins for this window:', error)
      }
    }
    void load()
    import('@tauri-apps/api/event')
      .then(({ listen }) => listen('hiven://plugins-changed', () => {
        if (!disposed) void load(true)
      }))
      .then((cleanup) => {
        if (disposed) cleanup()
        else unlisten = cleanup
      })
      .catch(() => undefined)
    return () => { disposed = true; unlisten?.() }
  }, [])
}
