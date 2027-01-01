import { useMemo } from 'react'
import { localized, type PluginSurfaceOpenTarget } from '../../store'
import type { Locale } from '../../i18n'
import { pluginRegistry, usePluginRegistryVersion } from '../../workspace/pluginRegistry'
import type { PluginDefinition } from '../../workspace/pluginTypes'

export function usePluginSurfaceTitle(target: PluginSurfaceOpenTarget | null, locale: Locale): string {
  const pluginRegistryVersion = usePluginRegistryVersion()
  return useMemo(() => {
    void pluginRegistryVersion
    if (!target) return ''
    const definition = pluginRegistry.getPluginDefinition(target.pluginId, target.source) as PluginDefinition<unknown> | undefined
    const surface = definition?.ui?.surfaces?.find((item) => item.id === target.surfaceId)
    return surface ? localized(surface.title, surface.titleI18n, locale) : ''
  }, [locale, pluginRegistryVersion, target])
}
