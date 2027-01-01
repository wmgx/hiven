import { searchableFieldsMatch, type SearchableFields } from '../searchRanking'
import { t, type Locale } from '../../i18n'
import type { DiscoveredApp, LauncherItem, LauncherSurfaceId } from '../launcher/types'
import { logLauncherPerfDuration, launcherPerfNow } from '../launcher/perf'
import { normalizeHostAppEntries } from './hostAppIndex'
import { useAppStore } from '../../store'
import { hasTauriBridge } from '../../utils/runtimeEnv'
import launcherHost from '../../i18n/locales/launcherHost'
import { getAppSearchAliases } from './appSearchAliases'

// v2: drop stale caches that used path-hash appIds (binary Info.plist parse failures)
// and avoid matching internal ids/paths in search.
const HOST_APP_INDEX_CACHE_KEY = 'hiven:host-app-launcher:index:v2'
/** Reopening the launcher refreshes the index in the background once it is this old. */
const APP_INDEX_CACHE_MAX_AGE_MS = 10 * 60 * 1000
/** Native event emitted by the desktop runtime after watched application directories settle. */
export const INSTALLED_APPS_CHANGED_EVENT = 'hiven://installed-apps-changed'

const indexListeners = new Set<() => void>()
let refreshInFlight: Promise<{ ok: true; count: number; refreshed: boolean } | { ok: false; message: string }> | null = null
let pendingForceRefresh = false

/** Notified after a background scan replaced the cached app list. */
export function subscribeHostAppIndexUpdated(listener: () => void): () => void {
  indexListeners.add(listener)
  return () => { indexListeners.delete(listener) }
}

type HostAppEntry = DiscoveredApp

type HostAppLauncherCache = {
  version: 1
  refreshedAt: number
  apps: HostAppEntry[]
}

const EMPTY_CACHE: HostAppLauncherCache = {
  version: 1,
  refreshedAt: 0,
  apps: [],
}

/** Avoid JSON.parse(localStorage) on every keystroke — search hits memory first. */
let memoryAppIndex: HostAppLauncherCache | null = null

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function isTauriRuntime(): boolean {
  return hasTauriBridge()
}

function readCache(): HostAppLauncherCache {
  if (memoryAppIndex) return memoryAppIndex
  const raw = storage()?.getItem(HOST_APP_INDEX_CACHE_KEY)
  if (!raw) {
    memoryAppIndex = EMPTY_CACHE
    return EMPTY_CACHE
  }
  try {
    const parsed = JSON.parse(raw) as HostAppLauncherCache
    if (parsed.version !== 1 || !Array.isArray(parsed.apps)) {
      memoryAppIndex = EMPTY_CACHE
      return EMPTY_CACHE
    }
    const cache: HostAppLauncherCache = {
      ...parsed,
      apps: normalizeHostAppEntries(parsed.apps),
    }
    memoryAppIndex = cache
    return cache
  } catch {
    memoryAppIndex = EMPTY_CACHE
    return EMPTY_CACHE
  }
}

function writeCache(apps: HostAppEntry[]): HostAppLauncherCache {
  const cache: HostAppLauncherCache = {
    version: 1,
    refreshedAt: Date.now(),
    apps: normalizeHostAppEntries(apps),
  }
  memoryAppIndex = cache
  storage()?.setItem(HOST_APP_INDEX_CACHE_KEY, JSON.stringify(cache))
  return cache
}

function shouldRefreshApplicationIndex(refreshedAt: number): boolean {
  return refreshedAt <= 0 || Date.now() - refreshedAt > APP_INDEX_CACHE_MAX_AGE_MS
}

async function discoverInstalledApps(): Promise<DiscoveredApp[]> {
  if (!isTauriRuntime()) throw new Error('Application discovery is only available in the desktop runtime.')
  const { invoke } = await import('@tauri-apps/api/core')
  return await invoke('discover_installed_apps') as DiscoveredApp[]
}

async function launchInstalledApp(appId: string): Promise<void> {
  if (!isTauriRuntime()) throw new Error('Application launch is only available in the desktop runtime.')
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('launch_installed_app', { appId })
}

function sourceLabel(app: HostAppEntry, locale: Locale): string {
  switch (app.source) {
    case 'applications':
      return t(locale, 'appLauncher.sourceApplication')
  }
}

type AppAliasMap = Record<string, string[]>

function appSearchFields(app: HostAppEntry, aliases: AppAliasMap): SearchableFields {
  // User aliases enrich search only, after catalog normalization. Never pass
  // them to app deduplication, process-owner resolution or launch arguments.
  return {
    id: '',
    title: app.name,
    titleI18n: app.nameI18n,
    aliases: getAppSearchAliases(app, aliases),
  }
}

function appMatchesQuery(app: HostAppEntry, query: string, locale: Locale, aliases: AppAliasMap): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return searchableFieldsMatch(appSearchFields(app, aliases), q, locale)
}

function appIconRef(appId: string): string {
  return `app-icon:${appId}`
}

async function refreshApplicationIndex(options: { force?: boolean } = {}): Promise<{ ok: true; count: number; refreshed: boolean } | { ok: false; message: string }> {
  if (options.force !== true) {
    const cache = readCache()
    if (cache.apps.length > 0 && !shouldRefreshApplicationIndex(cache.refreshedAt)) {
      return { ok: true, count: cache.apps.length, refreshed: false }
    }
  }
  if (refreshInFlight) {
    if (options.force === true) {
      pendingForceRefresh = true
    }
    return refreshInFlight
  }

  refreshInFlight = (async () => {
    try {
      let lastResult: { ok: true; count: number; refreshed: boolean } | { ok: false; message: string }
      do {
        pendingForceRefresh = false
        try {
          const apps = await discoverInstalledApps()
          const cache = writeCache(apps)
          for (const listener of [...indexListeners]) {
            try {
              listener()
            } catch (error) {
              console.warn('[app-launcher] Application index listener failed:', error)
            }
          }
          lastResult = { ok: true as const, count: cache.apps.length, refreshed: true }
        } catch (error) {
          lastResult = { ok: false as const, message: error instanceof Error ? error.message : String(error) }
        }
      } while (pendingForceRefresh)
      return lastResult
    } finally {
      pendingForceRefresh = false
      refreshInFlight = null
    }
  })()
  return refreshInFlight
}

/** Called when the launcher opens: rescans only when the cache is older than the max age. */
export function refreshHostApplicationIndexIfStale(): void {
  if (!isTauriRuntime()) return
  void refreshApplicationIndex().then((result) => {
    if (!result.ok) console.warn('[app-launcher] Application index refresh failed:', result.message)
  })
}

export function refreshHostApplicationIndexOnStartup(): void {
  refreshHostApplicationIndexIfStale()
}

/**
 * Subscribe to native application directory change events so newly installed,
 * uninstalled, or renamed apps refresh immediately without waiting for cache TTL.
 */
export function subscribeInstalledAppsChangedEvent(): () => void {
  if (!isTauriRuntime()) return () => {}
  let disposed = false
  let unlisten: (() => void) | undefined

  void import('@tauri-apps/api/event')
    .then(({ listen }) => {
      if (disposed) return undefined
      return listen(INSTALLED_APPS_CHANGED_EVENT, () => {
        if (disposed) return
        void refreshApplicationIndex({ force: true }).then((result) => {
          if (!result.ok) console.warn('[app-launcher] Application index refresh failed:', result.message)
        })
      })
    })
    .then((cleanup) => {
      if (!cleanup) return
      if (disposed) {
        cleanup()
      } else {
        unlisten = cleanup
      }
    })
    .catch((error) => {
      if (!disposed) {
        console.warn('[app-launcher] Failed to listen for installed apps changed event:', error)
      }
    })

  return () => {
    disposed = true
    unlisten?.()
    unlisten = undefined
  }
}

/**
 * Resolve an installed-app id from a display / process / window owner name.
 * Used by desktop window rows to load the same app-icon: assets as the app list.
 */
export function resolveInstalledAppIdByName(name: string): string | undefined {
  const needle = name.trim().toLowerCase()
  if (!needle) return undefined
  const apps = readCache().apps
  for (const app of apps) {
    if (app.name.trim().toLowerCase() === needle) return app.appId
    for (const localized of Object.values(app.nameI18n ?? {})) {
      if (localized?.trim().toLowerCase() === needle) return app.appId
    }
    for (const alias of app.aliases ?? []) {
      if (alias.trim().toLowerCase() === needle) return app.appId
    }
  }
  // Soft contains for owner names like "Google Chrome Helper" → "Google Chrome"
  let best: { appId: string; len: number } | undefined
  for (const app of apps) {
    const n = app.name.trim().toLowerCase()
    if (n.length >= 3 && (needle.includes(n) || n.includes(needle))) {
      if (!best || n.length > best.len) best = { appId: app.appId, len: n.length }
    }
  }
  return best?.appId
}

export function getHostAppLauncherStaticItems(): import("../launcher/types").LauncherItem[] {
  return [
    {
      systemKey: 'host:app-launcher:refresh',
      kind: 'host' as const,
      display: {
        title: launcherHost.en.actionRefreshAppsTitle,
        titleI18n: { zh: launcherHost.zh.actionRefreshAppsTitle },
        subtitle: launcherHost.en.actionRefreshAppsSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionRefreshAppsSubtitle },
        icon: 'RefreshCw',
        aliases: ['app', 'apps', 'application', 'refresh apps', 'scan apps', '应用', '刷新应用', '扫描应用'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['app-search'],
      execute: async () => {
        const result = await refreshApplicationIndex({ force: true })
        if (!result.ok) return { ok: false, message: result.message }
        return { ok: true }
      },
    },
  ] as import("../launcher/types").LauncherItem[]
}

export async function getHostAppLauncherDynamicItems({
  query,
  surfaceId,
  locale,
}: {
  query: string
  surfaceId: LauncherSurfaceId
  locale: Locale
}): Promise<LauncherItem[]> {
  if (surfaceId !== 'global-launcher') return []
  const startedAt = launcherPerfNow()
  const cache = readCache()
  const aliases = useAppStore.getState().settings.appSearchAliases
  const q = query.trim()
  // Source providers return every match; the shared ranker owns ordering and caps.
  const apps = q
    ? cache.apps.filter((app) => appMatchesQuery(app, query, locale, aliases))
    : cache.apps

  const items = apps.map((app) => ({
    systemKey: `host:app-launcher:app:${app.appId}`,
    kind: 'host' as const,
    display: {
      title: app.name,
      titleI18n: app.nameI18n,
      subtitle: app.displayPath || sourceLabel(app, locale),
      icon: appIconRef(app.appId),
      // Human names only — ranking must not match path/appId via aliases.
      aliases: getAppSearchAliases(app, aliases),
    },
    behavior: { type: 'perform' },
    surfaces: ['global-launcher'],
    requiredCapabilities: ['app-search'],
    ranking: {
      installedAt: app.installedAt,
    },
    execute: async () => {
      try {
        await launchInstalledApp(app.appId)
        return { ok: true }
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    },
  }))
  logLauncherPerfDuration('app-launcher:dynamic-items', startedAt, {
    queryLength: query.trim().length,
    cacheCount: cache.apps.length,
    matchedCount: apps.length,
    itemCount: items.length,
  })
  return items as import("../launcher/types").LauncherItem[]
}
