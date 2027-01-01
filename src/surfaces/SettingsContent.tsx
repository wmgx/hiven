import './SettingsContent.css'
import { useEffect, useRef, useState } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import { FileEdit, Hash, Keyboard, Languages, ListOrdered, Moon, Pin, RefreshCw, Type, WrapText } from 'lucide-react'
import { useAppStore } from '../store'
import { changeApplicationLocale } from '../changeApplicationLocale'
import { useT } from '../i18n'
import { changeLocaleThroughLauncher } from '../workspace/settingsLauncherTasks'
import { isSettingsWindow } from '../workspace/settingsWindow'
import { ShortcutRecorder } from '../components/ShortcutRecorder'
import { AppHotkeysSettings } from '../components/AppHotkeysSettings'
import { PinnedEntriesSettings } from '../components/PinnedEntriesSettings'
import { showToast } from '../workspace/toast'
import { NumberField } from '../ui/NumberField'
import { Switch } from '../ui/controls'
import { SettingsOptionSelect, SettingGroup, SettingsListRow } from './settings/SettingsPrimitives'
import { formatHotkeyRegistrationStatus } from './settings/settingsShared'
import { SystemPermissionsSection } from './settings/SystemPermissionsSection'
import { UpdateChecker } from './settings/UpdateCheckerSection'

export function SettingsContent() {
  const theme = useAppStore((s) => s.settings.theme)
  const fontSize = useAppStore((s) => s.settings.fontSize)
  const wordWrap = useAppStore((s) => s.settings.wordWrap)
  const lineNumbers = useAppStore((s) => s.settings.lineNumbers)
  const globalPinnedLauncherShortcut = useAppStore((s) => s.settings.globalPinnedLauncherShortcut)
  const quickEditorShortcut = useAppStore((s) => s.settings.quickEditorShortcut)
  const pasteQueueShortcut = useAppStore((s) => s.settings.pasteQueueShortcut)
  const updateSetting = useAppStore((s) => s.updateSetting)
  const locale = useAppStore((s) => s.locale)
  const t = useT('settings')
  const [appVersion, setAppVersion] = useState('')
  const [switchingLocale, setSwitchingLocale] = useState<string | null>(null)
  const switchingLocaleRef = useRef(false)

  useEffect(() => {
    getVersion().then((v) => setAppVersion(v)).catch(() => setAppVersion('dev'))
  }, [])

  return (
    <div className="sscroll" data-launcher-scrollable>
      {switchingLocale && (
        <div
          role="status"
          aria-live="polite"
          className="fixed inset-0 z-(--z-toast) flex items-center justify-center bg-(--scrim)"
        >
          <div className="flex items-center gap-3 rounded-xl border border-border bg-popover px-5 py-3.5 text-sm font-medium text-popover-foreground shadow-(--shadow-float)">
            <RefreshCw size={16} className="animate-spin text-primary" aria-hidden="true" />
            <span>{t('switchingLanguage')}</span>
          </div>
        </div>
      )}
      <SettingGroup title={t('general')}>
        <SettingsListRow icon={<Languages size={15} strokeWidth={2} />} name={t('language')}>
          <SettingsOptionSelect
            label={t('language')}
            value={locale}
            options={[
              { value: 'en', label: t('langEn') },
              { value: 'zh', label: t('langZh') },
            ]}
            onChange={(value) => {
              if (switchingLocaleRef.current || value === locale || (value !== 'en' && value !== 'zh')) return
              switchingLocaleRef.current = true
              setSwitchingLocale(value)
              void (isSettingsWindow() ? changeLocaleThroughLauncher(value) : changeApplicationLocale(value)).catch((error) => {
                console.warn('[hiven] Failed to switch language:', error)
                switchingLocaleRef.current = false
                setSwitchingLocale(null)
                showToast(t('languageSwitchFailed'), 'error')
              })
            }}
          />
        </SettingsListRow>
        <SettingsListRow icon={<Moon size={15} strokeWidth={2} />} name={t('themeMode')}>
          <SettingsOptionSelect
            label={t('themeMode')}
            value={theme}
            options={[
              { value: 'system', label: t('themeSystem') },
              { value: 'light', label: t('themeLight') },
              { value: 'dark', label: t('themeDark') },
            ]}
            onChange={(value) => {
              if (value === 'system' || value === 'light' || value === 'dark') {
                updateSetting('theme', value)
              }
            }}
          />
        </SettingsListRow>
        <PinnedEntriesSettings icon={<Pin size={15} strokeWidth={2} />} name={t('pinnedEntries')} />
      </SettingGroup>

      <SettingGroup title={t('hotkeys')}>
        <SettingsListRow
          icon={<Keyboard size={15} strokeWidth={2} />}
          name={t('globalPinnedLauncherShortcut')}
          desc={formatHotkeyRegistrationStatus(globalPinnedLauncherShortcut, t)}
        >
          <div className="flex flex-col items-end gap-1.5">
            <ShortcutRecorder
              value={globalPinnedLauncherShortcut ?? { kind: 'double-modifier', modifier: 'Command' }}
              allowDoubleModifier
              hint={globalPinnedLauncherShortcut?.kind === 'double-modifier'
                ? t('hotkeyAccessibilityHint', { modifier: globalPinnedLauncherShortcut.modifier })
                : undefined}
              onRecord={(recordedShortcut) => updateSetting('globalPinnedLauncherShortcut', recordedShortcut)}
              onClear={() => updateSetting('globalPinnedLauncherShortcut', { kind: 'disabled' })}
            />
            {globalPinnedLauncherShortcut?.registrationError?.includes('Accessibility permission') && (
              <button
                type="button"
                className="scripts-btn text-[length:var(--text-xs)] px-2.5 py-1"
                onClick={() => {
                  void import('@tauri-apps/api/core')
                    .then(({ invoke }) => invoke('open_system_settings_pane', { pane: 'accessibility' }))
                    .catch(() => undefined)
                }}
              >
                {t('openAccessibilitySettings')}
              </button>
            )}
          </div>
        </SettingsListRow>
        <SettingsListRow
          icon={<FileEdit size={15} strokeWidth={2} />}
          name={t('quickEditorShortcut')}
          desc={formatHotkeyRegistrationStatus(quickEditorShortcut, t)}
        >
          <ShortcutRecorder
            value={quickEditorShortcut ?? { kind: 'disabled' }}
            onRecord={(recordedShortcut) => updateSetting('quickEditorShortcut', recordedShortcut)}
            onClear={() => updateSetting('quickEditorShortcut', { kind: 'disabled' })}
          />
        </SettingsListRow>
        <SettingsListRow
          icon={<ListOrdered size={15} strokeWidth={2} />}
          name={t('pasteQueueShortcut')}
          desc={formatHotkeyRegistrationStatus(pasteQueueShortcut, t)}
        >
          <ShortcutRecorder
            value={pasteQueueShortcut ?? { kind: 'disabled' }}
            onRecord={(recordedShortcut) => updateSetting('pasteQueueShortcut', recordedShortcut)}
            onClear={() => updateSetting('pasteQueueShortcut', { kind: 'disabled' })}
          />
        </SettingsListRow>
      </SettingGroup>

      <SettingGroup title={t('appHotkeys')}>
        <div className="p-3.5">
          <AppHotkeysSettings />
        </div>
      </SettingGroup>

      <SettingGroup title={t('editor')}>
        <SettingsListRow icon={<Type size={15} strokeWidth={2} />} name={t('fontSize')}>
          <NumberField
            value={fontSize}
            min={10}
            max={24}
            aria-label={t('fontSize')}
            onChange={(value) => updateSetting('fontSize', value)}
          />
        </SettingsListRow>
        <SettingsListRow icon={<WrapText size={15} strokeWidth={2} />} name={t('wordWrap')}>
          <Switch checked={wordWrap} onCheckedChange={(value) => updateSetting('wordWrap', value)} aria-label={t('wordWrap')} />
        </SettingsListRow>
        <SettingsListRow icon={<Hash size={15} strokeWidth={2} />} name={t('lineNumbers')}>
          <Switch checked={lineNumbers} onCheckedChange={(value) => updateSetting('lineNumbers', value)} aria-label={t('lineNumbers')} />
        </SettingsListRow>
      </SettingGroup>

      <SettingGroup title={t('systemPermissions')}>
        <div className="p-3.5">
          <SystemPermissionsSection />
        </div>
      </SettingGroup>

      <div className="settings-about-card">
        <div className="settings-about-left">
          <div className="settings-about-mark" aria-hidden="true">h</div>
          <div className="settings-about-text">
            <span className="settings-about-name">hiven</span>
            <span className="settings-about-version">
              {t('currentVersion')} <span>v{appVersion}</span>
            </span>
          </div>
        </div>
        <div className="settings-about-right">
          <UpdateChecker />
        </div>
      </div>
    </div>
  )
}
