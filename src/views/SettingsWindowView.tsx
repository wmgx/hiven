import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { PluginSettingsDialog } from '../components/LazyPluginSettingsDialog'
import { SurfaceShell } from '../components/pluginSurface/SurfaceShell'
import { useLiftOnKeep, useReportFirstFrame } from '../components/pluginSurface/usePluginPageLifecycle'
import { SystemSettingsSurface } from '../components/SystemSettingsSurface'
import { useResolvedTheme } from '../components/useResolvedTheme'
import { WindowResizeHandles } from '../components/WindowResizeHandles'
import { pauseShortcutsThroughLauncher } from '../hotkeys/launcherShortcutPause'
import { t } from '../i18n'
import { useAppStore } from '../store'
import { consumeLocalEscapeLayer } from '../utils/localEscapeLayer'
import { registerBundledPluginPackages } from '../workspace/bundledPluginLoader'
import type { SettingsTab } from '../workspace/settingsWindow'
import { showToast } from '../workspace/toast'
import { useSyncedPlugins } from '../workspace/useSyncedPlugins'
import '../components/PluginSurfaceWindow.css'

registerBundledPluginPackages()

const TABS: readonly SettingsTab[] = ['settings', 'ai', 'plugins']
const asTab = (value: unknown): SettingsTab => TABS.find((tab) => tab === value) ?? 'settings'

/** Settings the user kept with ⌘D: open until closed, next to whatever the launcher does. */
export function SettingsWindowView() {
  const locale = useAppStore((state) => state.locale)
  const fontSize = useAppStore((state) => state.settings.fontSize)
  const theme = useResolvedTheme()
  const frameRef = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState(() => ({ id: asTab(new URLSearchParams(window.location.search).get('tab')), request: 0 }))
  const lift = useLiftOnKeep(frameRef)
  useSyncedPlugins()
  useReportFirstFrame()

  const close = useCallback(() => {
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().close())
      .catch((error) => console.warn('[hiven] Could not close settings:', error))
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.body.dataset.theme = theme
  }, [theme])

  useEffect(() => pauseShortcutsThroughLauncher(), [])

  useEffect(() => {
    // Loaded; the window may be shown now.
    void invoke('plugin_page_painted').catch((error) => console.warn('[hiven] Could not report settings as loaded:', error))
  }, [])

  useEffect(() => {
    const shown = () => {
      lift()
      showToast(t(useAppStore.getState().locale, 'palette.surfaceWindowKept'), 'success')
    }
    window.addEventListener('hiven:report-first-frame', shown, { once: true })
    return () => window.removeEventListener('hiven:report-first-frame', shown)
  }, [lift])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void import('@tauri-apps/api/event')
      .then(({ listen }) => listen<string>('hiven://settings-tab', ({ payload }) => {
        setTab((current) => ({ id: asTab(payload), request: current.request + 1 }))
      }))
      .then((stop) => { if (disposed) stop(); else unlisten = stop })
      .catch(() => undefined)
    return () => { disposed = true; unlisten?.() }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (consumeLocalEscapeLayer(event, frameRef.current)) return
      event.preventDefault()
      close()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [close])

  return (
    <div className="flux-spatial-shell plugin-surface-window-shell" data-theme={theme} data-page style={{ fontSize }}>
      <div ref={frameRef} className="plugin-surface-window-frame">
        <SurfaceShell title={t(locale, 'systemSettings.title')} icon="Settings" onClose={close} standalone style={{ height: '100%' }}>
          <SystemSettingsSurface initialTab={tab.id} request={tab.request} />
        </SurfaceShell>
      </div>
      <WindowResizeHandles inset={8} minWidth={640} minHeight={420} />
      <PluginSettingsDialog />
    </div>
  )
}
