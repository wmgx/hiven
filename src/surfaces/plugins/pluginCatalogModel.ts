import { getConfigDir } from '../../configInit'
import { t, type Locale } from '../../i18n'
import { makePluginT } from '../../i18n/pluginI18nRegistry'
import { localized } from '../../store'
import { formatPluginShortcutLabel } from '../../utils/formatPluginShortcutLabel'
import { hasTauriBridge } from '../../utils/runtimeEnv'
import { listBundledPluginPackageSummaries } from '../../workspace/bundledPluginLoader'
import {
  getPluginPermissionSnapshot,
  missingPluginPermissions,
} from '../../workspace/pluginPermissions'
import { pluginRegistry } from '../../workspace/pluginRegistry'
import { listPluginDirs, type PluginPackageSummary } from '../../workspace/pluginRuntime'
import { usePluginSettingsStore, type PluginSettingsSource } from '../../workspace/pluginSettingsStore'
import { usePluginStore } from '../../workspace/pluginStore'
import {
  pluginSurfaceShortcutKey,
  type usePluginSurfaceShortcutStore,
} from '../../workspace/pluginSurfaceShortcuts'
import type { DevPlugin, InstalledPlugin, PluginPermission } from '../../workspace/pluginTypes'
import { searchableFieldsMatch, type SearchableFields } from '../../workspace/searchRanking'

type PluginKind = 'builtin' | 'installed' | 'dev'
export type BusyMap = Record<string, boolean>
export type ErrorMap = Record<string, string>

export type PluginDetailRow = {
  key: string
  kind: PluginKind
  pluginId: string
  title: string
  subtitle: string
  version: string
  source: string
  status: string
  rawStatus: string
  folderPath: string
  sourceUrl?: string
  capabilities: string[]
  error?: string
  loading?: boolean
  settingsSource: PluginSettingsSource
  plugin: InstalledPlugin | DevPlugin | PluginPackageSummary
}

export function openPluginsSurfaceSettings(pluginId: string, source: PluginSettingsSource) {
  usePluginSettingsStore.getState().openSettingsDialog({
    pluginId,
    source,
    presentation: 'dialog' as const,
    context: { surfaceId: 'global-launcher' as const },
  })
}

export function sourceLabel(plugin: InstalledPlugin | DevPlugin, locale: Locale) {
  const source = plugin.source ?? 'local'
  if (source === 'github') return t(locale, 'scripts.source.github')
  if (source === 'zip') return t(locale, 'scripts.source.zip')
  if (source === 'builtin') return t(locale, 'scripts.source.builtin')
  return t(locale, 'scripts.source.local')
}

export function kindTag(kind: PluginKind, locale: Locale): string {
  if (kind === 'builtin') return t(locale, 'scripts.kindTagBuiltin')
  if (kind === 'dev') return t(locale, 'scripts.kindTagDev')
  return t(locale, 'scripts.kindTagInstalled')
}

export function statusLabel(status: string, locale: Locale) {
  if (status === 'enabled') return t(locale, 'scripts.status.enabled')
  if (status === 'disabled') return t(locale, 'scripts.status.disabled')
  if (status === 'error') return t(locale, 'scripts.status.error')
  if (status === 'loading') return t(locale, 'scripts.status.loading')
  if (status === 'active') return t(locale, 'scripts.status.active')
  if (status === 'blocked') return t(locale, 'scripts.status.blocked')
  return t(locale, 'scripts.status.available')
}

export function pluginDetailStatusKey(row: PluginDetailRow) {
  if (row.rawStatus === 'disabled') return 'is-disabled'
  if (row.rawStatus === 'blocked') return 'is-blocked'
  if (row.rawStatus === 'error') return 'is-error'
  return 'is-loaded'
}

export function packagePath(plugin: InstalledPlugin | DevPlugin) {
  return plugin.packagePath ?? plugin.folderPath ?? ''
}

function capabilitiesOf(plugin: InstalledPlugin | DevPlugin | PluginPackageSummary) {
  return Array.isArray(plugin.capabilities) ? plugin.capabilities : []
}

function pluginDisplayName(
  plugin: Pick<InstalledPlugin | DevPlugin | PluginPackageSummary, 'pluginId' | 'displayName' | 'displayNameI18n'>,
  locale: Locale,
) {
  return localized(plugin.displayName || plugin.pluginId, plugin.displayNameI18n, locale)
}

function pluginSearchFields(
  plugin: Pick<InstalledPlugin | DevPlugin | PluginPackageSummary, 'pluginId' | 'displayName' | 'displayNameI18n' | 'folderPath' | 'capabilities'> & { sourceUrl?: string },
): SearchableFields {
  return {
    id: plugin.pluginId,
    title: plugin.displayName || plugin.pluginId,
    titleI18n: plugin.displayNameI18n,
    aliases: [
      plugin.folderPath,
      plugin.sourceUrl,
      ...(Array.isArray(plugin.capabilities) ? plugin.capabilities : []),
    ].filter((value): value is string => Boolean(value)),
  }
}

function pluginMatchesQuery(
  plugin: Pick<InstalledPlugin | DevPlugin | PluginPackageSummary, 'pluginId' | 'displayName' | 'displayNameI18n' | 'folderPath' | 'capabilities'> & { sourceUrl?: string },
  query: string,
  locale: Locale,
) {
  return searchableFieldsMatch(pluginSearchFields(plugin), query, locale)
}

export function getRequestedPermissions(pluginId: string, source: PluginSettingsSource): PluginPermission[] {
  return pluginRegistry.getPluginPermissions(pluginId, source)
}

export function getMissingPermissions(pluginId: string, source: PluginSettingsSource): PluginPermission[] {
  const requested = getRequestedPermissions(pluginId, source)
  if (requested.length === 0) return []
  const snapshot = getPluginPermissionSnapshot(source, pluginId, requested)
  return missingPluginPermissions(snapshot, requested)
}

export function getGrantedPermissionCount(pluginId: string, source: PluginSettingsSource) {
  const requested = getRequestedPermissions(pluginId, source)
  if (requested.length === 0) return 0
  return requested.length - getMissingPermissions(pluginId, source).length
}

function isPluginBlocked(pluginId: string, source: PluginSettingsSource) {
  const definition = pluginRegistry.getPluginDefinition(pluginId, source)
  if (!definition?.background) return false
  return getMissingPermissions(pluginId, source).length > 0
}

export function isPluginEnabled(row: PluginDetailRow): boolean {
  if (row.kind === 'builtin') return true
  if (row.kind === 'installed') return (row.plugin as InstalledPlugin).status === 'enabled'
  if (row.kind === 'dev') return (row.plugin as DevPlugin).status === 'active'
  return false
}

export function hasPluginSettings(row: PluginDetailRow): boolean {
  const settingsContribution = pluginRegistry.getPluginDefinition(row.pluginId, row.settingsSource)?.settings
  if (!settingsContribution) return false
  return Boolean(settingsContribution.schema || settingsContribution.component)
}

export function primarySurfaceForPlugin(pluginId: string, source: PluginSettingsSource) {
  const definition = pluginRegistry.getPluginDefinition(pluginId, source)
  const surfaces = definition?.ui?.surfaces ?? []
  return surfaces.find((surface) => surface.entry?.launcher !== false) ?? surfaces[0]
}

export function shortcutBindableSurfaces(pluginId: string, source: PluginSettingsSource) {
  const definition = pluginRegistry.getPluginDefinition(pluginId, source)
  return definition?.ui?.surfaces?.filter((surface) => surface.entry?.shortcutBindable === true) ?? []
}

export function surfaceShortcutHintForPlugin(
  pluginId: string,
  source: PluginSettingsSource,
  pluginSurfaceShortcuts: ReturnType<typeof usePluginSurfaceShortcutStore.getState>['shortcuts'],
) {
  const surfaces = shortcutBindableSurfaces(pluginId, source)
  for (const surface of surfaces) {
    const shortcut = pluginSurfaceShortcuts[pluginSurfaceShortcutKey({ source, pluginId, surfaceId: surface.id })]
    if (shortcut?.accelerator) return formatPluginShortcutLabel(shortcut.accelerator)
  }
  return ''
}

export function getPluginDetailDescription(pluginId: string, source: PluginSettingsSource, currentLocale: Locale) {
  const definition = pluginRegistry.getPluginDefinition(pluginId, source)
  const schemaSection = definition?.settings?.schema?.sections.find((section) => section.description || section.descriptionI18n)
  if (schemaSection) return localized(schemaSection.description ?? '', schemaSection.descriptionI18n, currentLocale)
  if (definition?.settings?.component && (definition.settings.title || definition.settings.titleI18n)) {
    return localized(definition.settings.title ?? '', definition.settings.titleI18n, currentLocale)
  }
  const tool = definition?.tools?.find((item) => item.subtitle || item.subtitleI18n)
  if (tool) {
    return tool.subtitleI18n
      ? localized(tool.subtitle ?? '', tool.subtitleI18n, currentLocale)
      : makePluginT(pluginId, currentLocale)(tool.subtitle ?? '')
  }
  const surface = definition?.ui?.surfaces?.[0]
  if (surface) return localized(surface.title, surface.titleI18n, currentLocale)
  return ''
}

export function mergeInstalledPluginCatalog(
  plugins: Record<string, InstalledPlugin>,
  installedPackages: PluginPackageSummary[],
): InstalledPlugin[] {
  const byId = new Map<string, InstalledPlugin>()
  for (const plugin of Object.values(plugins).filter(Boolean)) {
    byId.set(plugin.pluginId, plugin)
  }
  for (const pkg of installedPackages) {
    const existing = byId.get(pkg.pluginId)
    if (existing) {
      if (pkg.error) {
        byId.set(pkg.pluginId, {
          ...existing,
          displayName: pkg.displayName,
          displayNameI18n: pkg.displayNameI18n,
          version: pkg.version,
          entry: pkg.entry,
          capabilities: pkg.capabilities,
          permissions: pkg.permissions ?? [],
          folderPath: pkg.folderPath,
          packagePath: pkg.folderPath,
          status: 'error',
          error: pkg.error,
        })
      }
      continue
    }
    byId.set(pkg.pluginId, {
      pluginId: pkg.pluginId,
      displayName: pkg.displayName,
      displayNameI18n: pkg.displayNameI18n,
      version: pkg.version,
      entry: pkg.entry,
      capabilities: pkg.capabilities,
      permissions: pkg.permissions ?? [],
      folderPath: pkg.folderPath,
      packagePath: pkg.folderPath,
      source: 'local',
      status: pkg.error ? 'error' : 'disabled',
      error: pkg.error,
      update: { status: 'idle' },
      installedAt: 0,
      updatedAt: 0,
    })
  }
  return Array.from(byId.values())
}

export function buildPluginDetailRows(params: {
  builtinPlugins: PluginPackageSummary[]
  installedList: InstalledPlugin[]
  devList: DevPlugin[]
  normalizedQuery: string
  locale: Locale
  busy: BusyMap
  errors: ErrorMap
}): PluginDetailRow[] {
  const { builtinPlugins, installedList, devList, normalizedQuery, locale, busy, errors } = params

  const filteredBuiltin = normalizedQuery
    ? builtinPlugins.filter((p) => pluginMatchesQuery(p, normalizedQuery, locale))
    : builtinPlugins
  const filteredInstalled = normalizedQuery
    ? installedList.filter((p) => pluginMatchesQuery(p, normalizedQuery, locale))
    : installedList
  const filteredDev = normalizedQuery
    ? devList.filter((p) => pluginMatchesQuery(p, normalizedQuery, locale))
    : devList

  const builtinRows: PluginDetailRow[] = filteredBuiltin.map((plugin) => ({
    key: `builtin:${plugin.pluginId}`,
    kind: 'builtin',
    pluginId: plugin.pluginId,
    title: pluginDisplayName(plugin, locale),
    subtitle: plugin.pluginId,
    version: plugin.version || '0.0.0',
    source: t(locale, 'scripts.source.builtin'),
    status: statusLabel(isPluginBlocked(plugin.pluginId, 'builtin') ? 'blocked' : 'available', locale),
    rawStatus: isPluginBlocked(plugin.pluginId, 'builtin') ? 'blocked' : 'available',
    folderPath: plugin.folderPath || '',
    capabilities: capabilitiesOf(plugin),
    error: plugin.error,
    settingsSource: 'builtin',
    plugin,
  }))

  const installedRows: PluginDetailRow[] = filteredInstalled.map((plugin) => ({
    key: plugin.pluginId,
    kind: 'installed',
    pluginId: plugin.pluginId,
    title: pluginDisplayName(plugin, locale),
    subtitle: plugin.pluginId,
    version: plugin.version || '0.0.0',
    source: sourceLabel(plugin, locale),
    status: statusLabel(isPluginBlocked(plugin.pluginId, 'installed') ? 'blocked' : plugin.status, locale),
    rawStatus: isPluginBlocked(plugin.pluginId, 'installed') ? 'blocked' : plugin.status,
    folderPath: packagePath(plugin),
    sourceUrl: plugin.sourceUrl,
    capabilities: capabilitiesOf(plugin),
    error: plugin.error || errors[plugin.pluginId] || plugin.update?.error,
    loading: Boolean(busy[plugin.pluginId]),
    settingsSource: 'installed',
    plugin,
  }))

  const devRows: PluginDetailRow[] = filteredDev.map((plugin) => {
    const key = `dev:${plugin.pluginId}`
    return {
      key,
      kind: 'dev',
      pluginId: plugin.pluginId,
      title: pluginDisplayName(plugin, locale),
      subtitle: plugin.pluginId,
      version: plugin.version || '0.0.0',
      source: sourceLabel(plugin, locale),
      status: statusLabel(isPluginBlocked(plugin.pluginId, 'dev') ? 'blocked' : plugin.status, locale),
      rawStatus: isPluginBlocked(plugin.pluginId, 'dev') ? 'blocked' : plugin.status,
      folderPath: packagePath(plugin),
      sourceUrl: plugin.sourceUrl,
      capabilities: capabilitiesOf(plugin),
      error: plugin.error || errors[key],
      loading: Boolean(busy[key]),
      settingsSource: 'dev',
      plugin,
    }
  })

  return [...builtinRows, ...installedRows, ...devRows]
}

export async function syncPluginDirectoryCatalog(isCancelled: () => boolean): Promise<{
  builtinPlugins: PluginPackageSummary[]
  installedPackages: PluginPackageSummary[]
} | null> {
  const initialBuiltin = listBundledPluginPackageSummaries()
  if (!hasTauriBridge()) {
    return { builtinPlugins: initialBuiltin, installedPackages: [] }
  }
  const configDir = await getConfigDir()
  if (!configDir || isCancelled()) {
    return isCancelled() ? null : { builtinPlugins: initialBuiltin, installedPackages: [] }
  }
  const builtinPlugins = listBundledPluginPackageSummaries(`${configDir}/plugins/builtin`)
  const installedSummaries = await listPluginDirs(`${configDir}/plugins/installed`)
  if (isCancelled()) return null

  const store = usePluginStore.getState()
  for (const pkg of installedSummaries) {
    if (pkg.error) continue
    if (store.plugins[pkg.pluginId]) {
      store.updatePluginMetadata(pkg.pluginId, {
        displayName: pkg.displayName,
        displayNameI18n: pkg.displayNameI18n,
        version: pkg.version,
        entry: pkg.entry,
        capabilities: pkg.capabilities,
        permissions: pkg.permissions ?? [],
        folderPath: pkg.folderPath,
        packagePath: pkg.folderPath,
      })
      continue
    }
    store.installPlugin({
      pluginId: pkg.pluginId,
      displayName: pkg.displayName,
      displayNameI18n: pkg.displayNameI18n,
      version: pkg.version,
      entry: pkg.entry,
      capabilities: pkg.capabilities,
      permissions: pkg.permissions ?? [],
      folderPath: pkg.folderPath,
      packagePath: pkg.folderPath,
      source: 'local',
      status: 'disabled',
      update: { status: 'idle' },
      installedAt: Date.now(),
      updatedAt: Date.now(),
    })
  }
  return { builtinPlugins, installedPackages: installedSummaries }
}
