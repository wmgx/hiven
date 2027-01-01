import '../surfaces/SettingsContent.css'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, PinOff, RefreshCw } from 'lucide-react'
import { useAppStore } from '../store'
import { t } from '../i18n'
import type { DiscoveredApp } from '../workspace/launcher/types'
import { describeFavoriteApp, type FavoriteAppScan } from '../workspace/launcher/favoriteAvailability'
import { pluginRegistry } from '../workspace/pluginRegistry'
import { localized } from '../store'
import { hasTauriBridge } from '../utils/runtimeEnv'

function resolvePinnedSystemOrPluginLabel(key: string, locale: 'zh' | 'en'): string | null {
  if (key.startsWith('plugin:')) {
    const parts = key.split(':')
    const source = parts.length >= 4 && (parts[1] === 'builtin' || parts[1] === 'installed' || parts[1] === 'dev') ? parts[1] : undefined
    const pluginId = source ? parts[2] : parts[1]
    const entryId = source ? parts.slice(3).join(':') : parts.slice(2).join(':')
    const def = source
      ? pluginRegistry.getPluginDefinition(pluginId, source)
      : pluginRegistry.getPluginDefinition(pluginId, 'builtin') ?? pluginRegistry.getPluginDefinition(pluginId, 'installed') ?? pluginRegistry.getPluginDefinition(pluginId, 'dev')
    if (def) {
      const item = def.launcher?.items?.find((candidate) => candidate.id === entryId)
      if (item) return localized(item.display.title, item.display.titleI18n, locale)
      const tool = def.tools?.find((candidate) => candidate.id === entryId)
      if (tool) return tool.title
      const surface = def.ui?.surfaces?.find((candidate) => candidate.id === entryId)
      if (surface) return localized(surface.title, surface.titleI18n, locale)
      return pluginId
    }
    return pluginId ? `${pluginId}${entryId ? ` · ${entryId}` : ''}` : null
  }
  return null
}

/** A removal-only view: these rows never participate in launcher selection. */
export function PinnedEntriesSettings({ icon, name }: { icon?: ReactNode; name?: string }) {
  const locale = useAppStore((s) => s.locale)
  const keys = useAppStore((s) => s.launcherFavoriteKeys)
  const labels = useAppStore((s) => s.launcherFavoriteLabels)
  const remove = useAppStore((s) => s.toggleLauncherFavorite)
  const [expanded, setExpanded] = useState(false)
  const [revision, setRevision] = useState(0)
  const [scan, setScan] = useState<FavoriteAppScan>({ status: 'loading', apps: [] })
  const [error, setError] = useState(false)
  const refreshButton = useRef<HTMLButtonElement>(null)
  const scanGeneration = useRef(0)

  useEffect(() => {
    if (!expanded) return
    const generation = ++scanGeneration.current
    const current = () => generation === scanGeneration.current
    void (async () => {
      try {
        if (!hasTauriBridge()) {
          if (current()) setScan({ status: 'unknown', apps: [] })
          return
        }
        const { invoke } = await import('@tauri-apps/api/core')
        const apps = await invoke<DiscoveredApp[]>('discover_installed_apps')
        if (current()) setScan({ status: 'ready', apps })
      } catch {
        if (current()) setScan({ status: 'error', apps: [] })
      }
    })()
    return () => { if (current()) scanGeneration.current += 1 }
  }, [expanded, revision])

  const triggerButton = (
    <div className="flex items-center gap-2">
      {expanded && (
        <button
          ref={refreshButton}
          type="button"
          className="inline-flex h-7 items-center gap-1 rounded-md bg-(--well) px-2 text-xs text-muted-foreground hover:bg-hover hover:text-foreground cursor-pointer"
          onClick={() => { scanGeneration.current += 1; setScan({ status: 'loading', apps: [] }); setRevision((value) => value + 1) }}
        >
          <RefreshCw size={12} className={scan.status === 'loading' ? 'animate-spin' : undefined} aria-hidden />
          {t(locale, 'settings.pinnedEntriesRefresh')}
        </button>
      )}
      <button
        type="button"
        className="inline-flex h-7 items-center gap-1.5 rounded-md bg-(--well) px-2.5 text-xs font-medium text-foreground hover:bg-hover cursor-pointer"
        aria-expanded={expanded}
        onClick={() => {
          const next = !expanded
          scanGeneration.current += 1
          if (next) setScan({ status: 'loading', apps: [] })
          setExpanded(next)
        }}
      >
        <span>{t(locale, 'settings.pinnedEntriesManage', { count: keys.length })}</span>
        {expanded ? <ChevronDown size={13} className="text-muted-foreground" aria-hidden /> : <ChevronRight size={13} className="text-muted-foreground" aria-hidden />}
      </button>
    </div>
  )

  const body = expanded ? (
    <div className="flex flex-col gap-1.5">
      {(scan.status === 'loading' || scan.status === 'error') && (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          {t(locale, scan.status === 'loading' ? 'settings.pinnedEntriesLoading' : 'settings.pinnedEntriesScanFailed')}
        </p>
      )}
      {keys.length === 0 ? (
        <p className="m-0 rounded-lg bg-(--well) px-3 py-2.5 text-xs text-muted-foreground">
          {t(locale, 'settings.pinnedEntriesEmpty')}
        </p>
      ) : (
        <ul className="m-0 list-none divide-y divide-(--border-subtle) rounded-lg bg-(--well) p-0 max-h-[260px] overflow-y-auto">
          {keys.map((key, index) => {
            const entry = describeFavoriteApp(key, scan)
            const entryName = entry.app?.nameI18n?.[locale] ?? entry.app?.name ?? labels[key]
              ?? resolvePinnedSystemOrPluginLabel(key, locale)
              ?? t(locale, 'settings.pinnedEntriesUnnamed', { number: index + 1 })
            return (
              <li key={key} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-foreground">{entryName}</div>
                  {entry.status === 'not-found' && (
                    <p className="m-0 mt-0.5 text-xs text-(--warning-text)">{t(locale, 'settings.pinnedEntriesNotFound')}</p>
                  )}
                </div>
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-background px-2 py-1 text-xs text-muted-foreground hover:bg-hover hover:text-foreground cursor-pointer"
                  aria-label={t(locale, 'settings.pinnedEntriesRemoveLabel', { name: entryName })}
                  onClick={() => {
                    try {
                      remove(key, false)
                      setError(false)
                      refreshButton.current?.focus()
                    } catch { setError(true) }
                  }}
                >
                  <PinOff size={12} aria-hidden />
                  <span>{t(locale, 'palette.actionUnpin')}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {error && <p role="alert" className="m-0 text-xs text-destructive-text">{t(locale, 'palette.favoriteSaveFailed')}</p>}
    </div>
  ) : null

  return (
    <div
      className={name ? 'srow-group' : 'flex flex-col gap-2'}
      onKeyDown={(event) => {
        // Native button activation remains intact; no launcher Enter/number routing.
        if (event.key === 'Enter' || /^[0-9]$/.test(event.key)) event.stopPropagation()
      }}
    >
      {name ? (
        <>
          <div className="srow">
            {icon && <div className="s-ico">{icon}</div>}
            <div className="s-main">
              <div className="s-name">{name}</div>
            </div>
            <div className="s-ctl">{triggerButton}</div>
          </div>
          {body && <div className="srow-expand-body">{body}</div>}
        </>
      ) : (
        <>
          <div className="flex items-center justify-end">{triggerButton}</div>
          {body}
        </>
      )}
    </div>
  )
}
