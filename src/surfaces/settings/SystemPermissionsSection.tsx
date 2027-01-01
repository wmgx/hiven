import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ExternalLink, RefreshCw, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react'
import { useT } from '../../i18n'
import { isNativeDesktopRuntime } from '../../utils/runtimeEnv'
import { runLauncherTask } from '../../workspace/settingsLauncherTasks'
import { showToast } from '../../workspace/toast'

type PermissionStatus = 'granted' | 'missing' | 'unknown'

type MacosPermissionsSnapshot = {
  accessibility: PermissionStatus
  screenRecording: PermissionStatus
  automation: PermissionStatus
}

type PermissionPane = 'accessibility' | 'screen-recording' | 'automation'

const INITIAL_SNAPSHOT: MacosPermissionsSnapshot = {
  accessibility: 'unknown',
  screenRecording: 'unknown',
  automation: 'unknown',
}

function statusBadge(status: PermissionStatus, t: ReturnType<typeof useT>) {
  if (status === 'granted') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-(--success-soft) px-2 py-0.5 text-[length:var(--text-xs)] font-medium text-(--success-text)">
        <ShieldCheck size={12} aria-hidden="true" />
        {t('systemPermissionsStatusGranted')}
      </span>
    )
  }
  if (status === 'missing') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-(--warning-soft) px-2 py-0.5 text-[length:var(--text-xs)] font-medium text-(--warning-text)">
        <ShieldAlert size={12} aria-hidden="true" />
        {t('systemPermissionsStatusMissing')}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-(--well) px-2 py-0.5 text-[length:var(--text-xs)] font-medium text-(--muted-foreground)">
      <ShieldQuestion size={12} aria-hidden="true" />
      {t('systemPermissionsStatusUnknown')}
    </span>
  )
}

export function SystemPermissionsSection() {
  const t = useT('settings')
  const [snapshot, setSnapshot] = useState<MacosPermissionsSnapshot>(INITIAL_SNAPSHOT)
  const [checking, setChecking] = useState(false)

  const fetchSnapshot = useCallback(async () => {
    if (!isNativeDesktopRuntime()) return
    try {
      const next = await runLauncherTask('app.permissions') as MacosPermissionsSnapshot
      setSnapshot(next)
    } catch {
      // Keep previous snapshot on transient errors.
    }
  }, [])

  const refresh = useCallback(async () => {
    if (!isNativeDesktopRuntime()) return
    setChecking(true)
    try {
      await fetchSnapshot()
    } finally {
      setChecking(false)
    }
  }, [fetchSnapshot])

  // Adaptive polling: 2.5s when a required permission is missing, 60s when healthy, paused when hidden.
  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let cancelled = false
    const poll = async () => {
      try {
        const next = await runLauncherTask('app.permissions') as MacosPermissionsSnapshot
        if (!cancelled) setSnapshot(next)
      } catch {
        // Keep previous snapshot on transient errors.
      }
    }
    void poll()
    const hasMissing = snapshot.accessibility === 'missing'
    const intervalMs = hasMissing ? 2_500 : 60_000
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void poll()
    }, intervalMs)
    const onFocus = () => { void poll() }
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [snapshot.accessibility])

  const openPane = useCallback(async (pane: PermissionPane) => {
    if (!isNativeDesktopRuntime()) return
    try {
      await invoke('open_system_settings_pane', { pane })
    } catch {
      showToast(t('systemPermissionsOpenFailed'), 'error')
    }
  }, [t])

  const rows: Array<{
    pane: PermissionPane
    title: string
    desc: string
    status: PermissionStatus
  }> = [
    {
      pane: 'accessibility',
      title: t('systemPermissionsAccessibilityTitle'),
      desc: t('systemPermissionsAccessibilityDesc'),
      status: snapshot.accessibility,
    },
    {
      pane: 'screen-recording',
      title: t('systemPermissionsScreenRecordingTitle'),
      desc: t('systemPermissionsScreenRecordingDesc'),
      status: snapshot.screenRecording,
    },
    {
      pane: 'automation',
      title: t('systemPermissionsAutomationTitle'),
      desc: t('systemPermissionsAutomationDesc'),
      status: snapshot.automation,
    },
  ]

  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-end">
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--subtle)] px-2 py-1 text-[length:var(--text-xs)] text-[var(--foreground)] hover:bg-[var(--hover)]"
          onClick={() => { void refresh() }}
          disabled={checking}
        >
          <RefreshCw size={12} className={checking ? 'animate-spin' : undefined} aria-hidden="true" />
          {t('systemPermissionsRefresh')}
        </button>
      </div>
      {rows.map((row) => (
        <div
          key={row.pane}
          className="flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--subtle)] p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--text-sm)] font-medium text-[var(--foreground)]">{row.title}</span>
              {statusBadge(row.status, t)}
            </div>
            <button
              type="button"
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--background)] px-2 py-1 text-[length:var(--text-xs)] text-[var(--foreground)] hover:bg-[var(--hover)]"
              onClick={() => { void openPane(row.pane) }}
            >
              <ExternalLink size={12} aria-hidden="true" />
              {t('systemPermissionsOpenSettings')}
            </button>
          </div>
          <p className="m-0 text-[length:var(--text-xs)] leading-relaxed text-[var(--muted-foreground)]">
            {row.desc}
          </p>
        </div>
      ))}
    </div>
  )
}
