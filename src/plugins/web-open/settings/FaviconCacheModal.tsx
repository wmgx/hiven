/**
 * Settings modal: list / remove / clear plugin-internal favicon cache.
 */

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@hiven/plugin-ui'
import { Globe2 } from 'lucide-react'
import type { PluginSettingsModalBodyProps } from '@hiven/plugin'
import {
  clearFaviconCache,
  listFaviconCacheEntries,
  removeFaviconCacheEntry,
  type FaviconCacheListEntry,
} from '../faviconCache'
import type { WebQuickOpenSettings } from './model'

function formatAge(fetchedAt: number, locale: string): string {
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  const ageMs = Math.max(0, Date.now() - fetchedAt)
  const minutes = Math.floor(ageMs / 60_000)
  if (minutes < 1) return formatter.format(0, 'second')
  if (minutes < 60) return formatter.format(-minutes, 'minute')
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return formatter.format(-hours, 'hour')
  return formatter.format(-Math.floor(hours / 24), 'day')
}

export function FaviconCacheModal({
  host,
  source,
  pluginId,
  locale,
  t,
}: PluginSettingsModalBodyProps<WebQuickOpenSettings>) {
  const [entries, setEntries] = useState<FaviconCacheListEntry[]>([])
  const [iconUrls, setIconUrls] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    if (!confirmClear) return
    const timer = window.setTimeout(() => setConfirmClear(false), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmClear])

  const fetchEntries = useCallback(async () => {
    const next = await listFaviconCacheEntries(host.storage, source, pluginId)
    const urls: Record<string, string> = {}
    await Promise.all(next.map(async (entry) => {
      try {
        urls[entry.domain] = await host.storage.blob.url(entry.blobId)
      } catch {
        // ignore missing blobs
      }
    }))
    return { next, urls }
  }, [host.storage, pluginId, source])

  useEffect(() => {
    let cancelled = false
    void fetchEntries()
      .then(({ next, urls }) => {
        if (cancelled) return
        setEntries(next)
        setIconUrls(urls)
      })
      .catch(() => {
        if (cancelled) return
        setEntries([])
        setIconUrls({})
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [fetchEntries])

  const handleRemove = async (domain: string) => {
    setBusy(true)
    setConfirmClear(false)
    try {
      await removeFaviconCacheEntry(host.storage, domain)
      setEntries((prev) => prev.filter((item) => item.domain !== domain))
      setIconUrls((prev) => {
        const next = { ...prev }
        delete next[domain]
        return next
      })
    } catch {
      host.showMessage(t('faviconCache.removeFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleClearAll = async () => {
    if (!confirmClear) {
      setConfirmClear(true)
      return
    }
    setBusy(true)
    setConfirmClear(false)
    try {
      await clearFaviconCache(host.storage)
      setEntries([])
      setIconUrls({})
    } catch {
      host.showMessage(t('faviconCache.clearFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="web-open-favicon-cache">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)' }}>
          {loading ? t('faviconCache.loading') : t('faviconCache.count', { count: entries.length })}
        </span>
        <Button
          type="button"
          variant={confirmClear ? 'danger' : 'secondary'}
          disabled={busy || loading || entries.length === 0}
          onClick={() => void handleClearAll()}
        >
          {t(confirmClear ? 'faviconCache.clearAllConfirm' : 'faviconCache.clearAll')}
        </Button>
      </div>

      {entries.length === 0 && !loading ? (
        <div
          style={{
            fontSize: 'var(--text-base)',
            color: 'var(--muted-foreground)',
            padding: '28px 16px',
            textAlign: 'center',
            borderRadius: 10,
            border: '1px dashed var(--border)',
            background: 'var(--subtle)',
          }}
        >
          {t('faviconCache.empty')}
        </div>
      ) : (
        <ul
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            maxHeight: 360,
            overflowY: 'auto',
          }}
          data-launcher-scrollable
        >
          {entries.map((entry) => (
            <li
              key={entry.domain}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '8px 10px',
                borderRadius: 8,
                border: '1px solid var(--border-subtle)',
                background: 'var(--background)',
                boxShadow: 'var(--shadow-subtle)',
              }}
            >
              {iconUrls[entry.domain] ? (
                <img
                  src={iconUrls[entry.domain]}
                  alt=""
                  width={16}
                  height={16}
                  style={{ borderRadius: 3, flexShrink: 0, background: 'var(--well)' }}
                />
              ) : (
                <Globe2 size={16} style={{ flexShrink: 0, opacity: 0.55 }} aria-hidden="true" />
              )}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 'var(--text-base)', fontWeight: 500, color: 'var(--foreground)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {entry.domain}
                </div>
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)' }}>
                  {formatAge(entry.fetchedAt, locale)}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => void handleRemove(entry.domain)}
              >
                {t('faviconCache.remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
