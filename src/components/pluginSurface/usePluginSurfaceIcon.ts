import type { PluginSurfaceOpenTarget } from '../../store'
import { pluginRegistry, usePluginRegistryVersion } from '../../workspace/pluginRegistry'

export function usePluginSurfaceIcon(target: PluginSurfaceOpenTarget | null): string {
  usePluginRegistryVersion()
  if (!target) return 'Puzzle'
  const def = pluginRegistry.getPluginDefinition(target.pluginId, target.source)
  if (!def) return 'Puzzle'
  return def.ui?.surfaces?.find(surface => surface.id === target.surfaceId)?.icon
    ?? def.ui?.surfaces?.find(surface => Boolean(surface.icon))?.icon
    ?? def.launcher?.items?.find(item => typeof item.display?.icon === 'string')?.display?.icon
    ?? def.tools?.find(tool => typeof tool.icon === 'string')?.icon
    ?? 'Puzzle'
}
