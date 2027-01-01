import { lazy, Suspense, useState } from 'react'
import { usePluginSettingsStore } from '../workspace/pluginSettingsStore'

const LazyPluginSettingsDialogImpl = lazy(() =>
  import('./PluginSettingsDialog').then((module) => ({ default: module.PluginSettingsDialog })),
)

/**
 * Defers loading the settings dialog chunk until a plugin settings dialog is
 * actually opened, then stays mounted so close transitions remain smooth.
 */
export function PluginSettingsDialog() {
  const target = usePluginSettingsStore((s) => s.settingsDialogTarget)
  const shouldLoad = Boolean(target && target.presentation !== 'global-launcher')
  const [activated, setActivated] = useState(shouldLoad)

  if (shouldLoad && !activated) {
    setActivated(true)
  }

  if (!activated) return null
  return (
    <Suspense fallback={null}>
      <LazyPluginSettingsDialogImpl />
    </Suspense>
  )
}
