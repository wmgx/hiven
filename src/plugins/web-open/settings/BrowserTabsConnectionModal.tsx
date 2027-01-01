/**
 * Settings modal: Chromium bridge connection status + browsing-history / idle
 * toggles + extension install guide. Merged into web-open; reads/writes the
 * nested `browser` settings. All copy goes through the plugin locale (t) — no
 * inline locale branches.
 *
 * Sectioned into cards. Toggles and selects use the shared plugin-ui primitives
 * so interaction (keyboard, portal menus, theme) stays with the host adapter.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { PluginSettingsModalBodyProps } from '@hiven/plugin'
import { getPluginHostSdk } from '@hiven/plugin'
import { Button, ValueChip, Switch } from '@hiven/plugin-ui'
import {
  HISTORY_SEARCH_DAY_OPTIONS,
  IDLE_TIMEOUT_PRESET_MINUTES,
  clampIdleTimeoutMinutes,
  idleTimeoutPresetKey,
  normalizeBrowserTabsSettings,
  type BrowserTabsSettings,
} from '../browserTabsModel'
import type { WebQuickOpenSettings } from './model'

type BridgeLine = {
  running: boolean
  fresh: boolean
  targetCount: number
  historyCount: number
  port: number
  /** Version the browser is running; null = extension too old to report one. */
  extensionVersion: string | null
  bundledExtensionVersion: string | null
  /** The extension cannot authenticate: it predates the bridge token or was rejected. */
  needsUpgrade: boolean
}

function StatusChip({ label, tone }: { label: string; tone: 'on' | 'off' | 'muted' }) {
  const color = tone === 'on' ? 'var(--success-text)' : 'var(--muted-foreground)'
  const dotColor = tone === 'on' ? 'var(--success)' : 'var(--muted-foreground)'
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 9px 4px 7px',
        borderRadius: 999,
        background: tone === 'on' ? 'var(--success-soft)' : 'var(--muted)',
        border: tone === 'on' ? '1px solid var(--green-6)' : '1px solid var(--border)',
        fontSize: 'var(--text-sm)',
        fontWeight: 500,
        color,
        width: 'fit-content',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: dotColor, flex: 'none' }} />
      {label}
    </span>
  )
}

function Card({ children, dimmed }: { children: ReactNode; dimmed?: boolean }) {
  return (
    <div
      style={{
        border: '1px solid var(--border-subtle)',
        borderRadius: 10,
        padding: '13px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 7,
        background: 'var(--background)',
        boxShadow: 'var(--shadow-card)',
        opacity: dimmed ? 0.58 : 1,
        transition: 'opacity 140ms ease',
      }}
    >
      {children}
    </div>
  )
}

export function BrowserTabsConnectionModal(props: PluginSettingsModalBodyProps<WebQuickOpenSettings>) {
  const { value: root, setValue: setRoot, t } = props
  const value = normalizeBrowserTabsSettings(root.browser)
  const setValue = (next: BrowserTabsSettings) => setRoot({ ...root, browser: next })
  const sdk = getPluginHostSdk()

  const [bridge, setBridge] = useState<BridgeLine | null>(null)
  const [busy, setBusy] = useState(false)
  const [lastPath, setLastPath] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const fetchBridgeLine = useCallback(async (): Promise<BridgeLine | null> => {
    try {
      const status = await sdk.desktopTargets.bridge.status()
      if (!status) return null
      const src = status.sources.find((s) => s.sourceId === 'browser.chromium')
      return {
        running: status.running,
        fresh: Boolean(src?.fresh),
        targetCount: src?.targetCount ?? 0,
        historyCount: src?.historyCount ?? 0,
        port: status.port,
        extensionVersion: src?.extensionVersion ?? null,
        bundledExtensionVersion: status.bundledExtensionVersion ?? null,
        needsUpgrade: Boolean(status.unauthorizedExtension) || status.sources.some((s) => s.extensionOutdated === true),
      }
    } catch {
      return null
    }
  }, [sdk])

  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      const next = await fetchBridgeLine()
      if (!cancelled) setBridge(next)
    }
    void poll()
    const timer = window.setInterval(() => {
      void poll()
    }, 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [fetchBridgeLine])

  const connected = value.enabled && Boolean(bridge?.running && bridge.fresh)
  const statusTone: 'on' | 'off' | 'muted' = !value.enabled ? 'muted' : connected ? 'on' : 'off'
  const statusLabel = (() => {
    if (!value.enabled) return t('settings.disabled')
    if (!bridge) return t('settings.desktopUnavailable')
    if (!bridge.running) return t('settings.bridgeDown')
    if (!bridge.fresh) return t('settings.waiting')
    return t('settings.connectedShort')
  })()
  const extensionOutdated = Boolean(
    connected && bridge?.bundledExtensionVersion && bridge.extensionVersion !== bridge.bundledExtensionVersion,
  )
  const statusDetail =
    connected && bridge
      ? t('settings.connectedDetail', { tabs: bridge.targetCount, history: bridge.historyCount, port: bridge.port })
      : null

  const showInstallOpen = !connected || Boolean(bridge?.needsUpgrade) || extensionOutdated

  return (
    <div className="flex flex-col" style={{ gap: 10 }}>
      <Card>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span style={{ fontSize: 'var(--text-base)', fontWeight: 600, color: 'var(--foreground)' }}>{t('settings.enableSearch')}</span>
          <Switch
            className="is-compact"
            aria-label={t('settings.enableSearch')}
            checked={value.enabled}
            onCheckedChange={(checked) => setValue({ ...value, enabled: checked })}
          />
        </div>
      </Card>

      <Card dimmed={!value.enabled}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span style={{ fontSize: 'var(--text-base)', fontWeight: 600, color: 'var(--foreground)' }}>{t('settings.connection')}</span>
          <StatusChip label={statusLabel} tone={statusTone} />
        </div>
        {statusDetail && (
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)' }}>{statusDetail}</span>
        )}
        {bridge?.needsUpgrade && (
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--warning-text)', lineHeight: 1.5 }}>
            {t('settings.extensionUpgrade')}
          </span>
        )}
        {!bridge?.needsUpgrade && extensionOutdated && bridge && (
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--warning-text)', lineHeight: 1.5 }}>
            {t('settings.extensionOutdated', {
              current: bridge.extensionVersion ?? t('settings.extensionVersionUnknown'),
              bundled: bridge.bundledExtensionVersion ?? '',
            })}
          </span>
        )}
        <Button
          type="button"
          style={{ alignSelf: 'flex-start', marginTop: 2 }}
          onClick={() => {
            void fetchBridgeLine().then((next) => setBridge(next))
          }}
        >
          {t('settings.refresh')}
        </Button>
      </Card>

      <Card dimmed={!value.enabled}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
            <span style={{ fontSize: 'var(--text-base)', fontWeight: 600, color: 'var(--foreground)' }}>{t('settings.history')}</span>
            <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)', lineHeight: 1.5 }}>
              {t('settings.historyHelp')}
            </span>
          </div>
          <Switch
            className="is-compact"
            aria-label={t('settings.history')}
            disabled={!value.enabled}
            checked={value.historyEnabled !== false}
            onCheckedChange={(checked) => setValue({ ...value, historyEnabled: checked })}
          />
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-sm)', marginTop: 2 }}>
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)' }}>{t('settings.historySearchRange')}</span>
          <ValueChip
            label={t('settings.historySearchRange')}
            hideLabel
            disabled={!value.enabled || value.historyEnabled === false}
            value={String(value.historySearchDays)}
            options={HISTORY_SEARCH_DAY_OPTIONS.map((days) => ({
              value: String(days),
              label: days === 'all'
                ? t('settings.historySearchRange.all')
                : t('settings.historySearchRange.days', { days }),
            }))}
            onChange={(next) => {
              const raw = String(next)
              setValue({ ...value, historySearchDays: raw === 'all' ? 'all' : Number(raw) as BrowserTabsSettings['historySearchDays'] })
            }}
          />
        </label>
      </Card>

      <Card dimmed={!value.enabled}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
            <span style={{ fontSize: 'var(--text-base)', fontWeight: 600, color: 'var(--foreground)' }}>{t('settings.idle')}</span>
            <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)', lineHeight: 1.5 }}>
              {t('settings.idleHelp')}
            </span>
          </div>
          <Switch
            className="is-compact"
            aria-label={t('settings.idle')}
            disabled={!value.enabled}
            checked={value.autoCloseIdleTabs === true}
            onCheckedChange={(checked) => setValue({ ...value, autoCloseIdleTabs: checked })}
          />
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-sm)', marginTop: 2 }}>
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)' }}>{t('settings.idleTimeout')}</span>
          <ValueChip
            label={t('settings.idleTimeout')}
            hideLabel
            disabled={!value.enabled || value.autoCloseIdleTabs !== true}
            value={String(clampIdleTimeoutMinutes(value.idleTimeoutMinutes))}
            options={(() => {
              const current = clampIdleTimeoutMinutes(value.idleTimeoutMinutes)
              const options = IDLE_TIMEOUT_PRESET_MINUTES.map((minutes) => ({
                value: String(minutes),
                label: t(`settings.idleTimeout.${idleTimeoutPresetKey(minutes)}`),
              }))
              if (!(IDLE_TIMEOUT_PRESET_MINUTES as readonly number[]).includes(current)) {
                return [
                  ...options,
                  { value: String(current), label: t('settings.idleTimeout.custom', { minutes: current }) },
                ]
              }
              return options
            })()}
            onChange={(next) => {
              setValue({ ...value, idleTimeoutMinutes: clampIdleTimeoutMinutes(String(next)) })
            }}
          />
        </label>
      </Card>

      <details
        open={showInstallOpen}
        style={{
          border: '1px solid var(--border-subtle)',
          borderRadius: 10,
          padding: '11px 14px',
          background: 'var(--background)',
          boxShadow: 'var(--shadow-card)',
        }}
      >
        <summary style={{ fontSize: 'var(--text-base)', fontWeight: 600, color: 'var(--foreground)', cursor: 'pointer', userSelect: 'none' }}>
          {t('settings.install')}
        </summary>
        <div className="flex flex-col" style={{ gap: 8, marginTop: 8 }}>
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)', lineHeight: 1.55, whiteSpace: 'pre-line' }}>
            {t('settings.installSteps')}
          </span>
          <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setBusy(true)
                setMessage(null)
                void sdk.desktopTargets
                  .openChromiumExtensionInstallFolder()
                  .then(({ path }) => {
                    setLastPath(path)
                  })
                  .catch((error: unknown) => {
                    setMessage(error instanceof Error ? error.message : String(error))
                  })
                  .finally(() => setBusy(false))
              }}
            >
              {t('settings.openFolder')}
            </Button>
            <Button
              type="button"
              disabled={busy || !lastPath}
              onClick={() => {
                if (!lastPath) return
                const writeText = props.host?.clipboard?.writeText
                if (!writeText) {
                  setMessage(t('settings.copyFailed'))
                  return
                }
                void writeText(lastPath).then(
                  () => setMessage(t('settings.pathCopied')),
                  () => setMessage(t('settings.copyFailed')),
                )
              }}
            >
              {t('settings.copyPath')}
            </Button>
          </div>
          {lastPath && (
            <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)', wordBreak: 'break-all' }}>
              {lastPath}
            </span>
          )}
          {message && <span style={{ fontSize: 'var(--text-sm)', color: 'var(--muted-foreground)' }}>{message}</span>}
        </div>
      </details>
    </div>
  )
}
