/**
 * Foreground Application Menu Command Search — Host Provider
 *
 * Queries macOS Accessibility menu items of the current foreground application
 * on demand when the user types in Global Launcher. Never queries on empty open
 * so launcher first paint stays unaffected.
 *
 * Borrowed foreground menu items carry a negative `scoreBias` so hiven's own
 * commands and installed apps always win equal match tiers, while still teaching
 * the user each menu command's native macOS shortcut.
 */

import { t, type Locale } from '../../i18n'
import type { LauncherItem, LauncherSurfaceId } from '../launcher/types'
import { scoreSearchableFields, type SearchableFields } from '../searchRanking'
import { hasTauriBridge } from '../../utils/runtimeEnv'

export type ForegroundMenuItem = {
  title: string
  path: string[]
  shortcut?: string
}

export type ForegroundMenuSnapshot = {
  pid: number
  appName: string
  bundleId?: string
  items: ForegroundMenuItem[]
}

/** Borrowed foreground menu commands rank below native commands & apps on equal match tiers. */
export const FOREGROUND_MENU_SCORE_BIAS = -150
/** Cap per-query menu rows so a large app menu bar never crowds out native launcher results. */
export const FOREGROUND_MENU_QUERY_LIMIT = 8
const CLIENT_CACHE_TTL_MS = 1_500

const MENU_PREFIX_PATTERNS = [
  /^menu(?:\s+|$)/i,
  /^菜单(?:\s+|$)/,
]

export function stripMenuQueryPrefix(query: string): { rest: string; explicit: boolean } {
  const trimmed = query.trim()
  for (const pattern of MENU_PREFIX_PATTERNS) {
    const match = pattern.exec(trimmed)
    if (match) {
      return {
        rest: trimmed.slice(match[0].length).trim(),
        explicit: true,
      }
    }
  }
  return { rest: trimmed, explicit: false }
}

function isTauriRuntime(): boolean {
  return hasTauriBridge()
}

let cachedSnapshot: { snapshot: ForegroundMenuSnapshot | null; fetchedAt: number } | null = null
let inflightSnapshot: Promise<ForegroundMenuSnapshot | null> | null = null

export function clearForegroundMenuCache(): void {
  cachedSnapshot = null
}

async function fetchForegroundMenuSnapshotCached(): Promise<ForegroundMenuSnapshot | null> {
  if (!isTauriRuntime()) return null
  const now = Date.now()
  if (cachedSnapshot && now - cachedSnapshot.fetchedAt < CLIENT_CACHE_TTL_MS) {
    return cachedSnapshot.snapshot
  }
  if (inflightSnapshot) return inflightSnapshot
  inflightSnapshot = (async () => {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const result = await invoke<ForegroundMenuSnapshot | null>('list_foreground_menu_items')
      const snapshot = result && Array.isArray(result.items) && result.items.length > 0 ? result : null
      cachedSnapshot = { snapshot, fetchedAt: Date.now() }
      return snapshot
    } catch {
      cachedSnapshot = { snapshot: null, fetchedAt: Date.now() }
      return null
    } finally {
      inflightSnapshot = null
    }
  })()
  return inflightSnapshot
}

async function defaultPressForegroundMenuItem(
  pid: number,
  path: string[],
  title: string,
): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('press_foreground_menu_item', { pid, path, title })
}

function toMenuSearchableFields(
  snapshot: ForegroundMenuSnapshot,
  item: ForegroundMenuItem,
): SearchableFields {
  const breadcrumb = item.path.join(' ')
  return {
    id: `${snapshot.pid}:${item.path.join('\u001f')}:${item.title}`,
    title: item.title,
    description: [snapshot.appName, ...item.path].join(' › '),
    aliases: [snapshot.appName, ...item.path, breadcrumb, 'menu', '菜单'].filter(Boolean),
  }
}

export function buildForegroundMenuLauncherItems(
  snapshot: ForegroundMenuSnapshot | null,
  query: string,
  locale: Locale,
  options?: {
    pressItem?: (pid: number, path: string[], title: string) => Promise<void>
    onAfterPress?: () => void
  },
): LauncherItem[] {
  if (!snapshot || snapshot.items.length === 0) return []
  const trimmedQuery = query.trim()
  if (!trimmedQuery) return []

  const { rest, explicit } = stripMenuQueryPrefix(trimmedQuery)
  const filter = rest.trim()

  const scored: Array<{ item: ForegroundMenuItem; score: number }> = []
  for (const item of snapshot.items) {
    if (!filter) {
      if (explicit) {
        scored.push({ item, score: 1 })
      }
      continue
    }
    const score = scoreSearchableFields(toMenuSearchableFields(snapshot, item), filter, locale)
    if (score > 0) {
      scored.push({ item, score })
    }
  }

  if (scored.length === 0) return []

  scored.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title))
  const top = scored.slice(0, FOREGROUND_MENU_QUERY_LIMIT)
  const pressItem = options?.pressItem ?? defaultPressForegroundMenuItem
  const onAfterPress = options?.onAfterPress ?? clearForegroundMenuCache

  return top.map(({ item }) => {
    const breadcrumb = [snapshot.appName, ...item.path].join(' › ')
    const systemKey = `host.menu:${snapshot.pid}:${item.path.join('\u001f')}:${item.title}`
    return {
      systemKey,
      kind: 'host',
      display: {
        title: item.title,
        titleI18n: { en: item.title, zh: item.title },
        subtitle: breadcrumb,
        subtitleI18n: { en: breadcrumb, zh: breadcrumb },
        icon: 'Command',
        shortcut: item.shortcut,
        aliases: [
          snapshot.appName,
          ...item.path,
          item.path.join(' '),
          'menu',
          '菜单',
          ...(explicit ? [trimmedQuery] : []),
        ].filter(Boolean),
        kindLabel: t('en', 'palette.kindMenu'),
        kindLabelI18n: {
          en: t('en', 'palette.kindMenu'),
          zh: t('zh', 'palette.kindMenu'),
        },
      },
      ranking: {
        scoreBias: explicit ? 0 : FOREGROUND_MENU_SCORE_BIAS,
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      recordUsage: false,
      experienceRecord: false,
      execute: async () => {
        try {
          await pressItem(snapshot.pid, item.path, item.title)
          onAfterPress()
          return { ok: true }
        } catch {
          onAfterPress()
          return {
            ok: false,
            message: t(locale, 'palette.menuActionFailed'),
          }
        }
      },
    }
  })
}

export async function getHostForegroundMenuLauncherDynamicItems({
  query,
  surfaceId,
  locale,
  signal,
}: {
  query: string
  surfaceId: LauncherSurfaceId
  locale: Locale
  signal?: AbortSignal
}): Promise<LauncherItem[]> {
  if (surfaceId !== 'global-launcher') return []
  // Never inspect foreground app AX menus on empty open (protects hot-open latency).
  if (!query.trim()) return []
  if (signal?.aborted) return []
  const snapshot = await fetchForegroundMenuSnapshotCached()
  if (signal?.aborted) return []
  return buildForegroundMenuLauncherItems(snapshot, query, locale)
}
