import { t } from '../../i18n'
import { useAppStore } from '../../store'
import { canOpenSettingsWindow, hasSettingsDraft, showSettingsWindow, type SettingsTab } from '../../workspace/settingsWindow'
import { showToast } from '../../workspace/toast'

let moving = false

/** ⌘D on a settings page: settings get a window of their own and the launcher is free again. */
export function moveSettingsToOwnWindow(tab: SettingsTab): void {
  if (moving) return
  const notify = (key: string, level: 'info' | 'error') => showToast(t(useAppStore.getState().locale, key), level)
  if (!canOpenSettingsWindow()) { notify('palette.surfaceWindowUnsupported', 'info'); return }
  if (hasSettingsDraft()) { notify('palette.settingsDraftFirst', 'info'); return }
  moving = true
  void showSettingsWindow(tab)
    .then(() => useAppStore.getState().clearLauncherHostSurface())
    .catch((error) => {
      console.warn('[hiven] Could not open settings in their own window:', error)
      notify('palette.settingsWindowFailed', 'error')
    })
    .finally(() => { moving = false })
}
