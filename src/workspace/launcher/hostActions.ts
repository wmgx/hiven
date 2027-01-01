import { useQuickEditorStore } from '../quickEditor/quickEditorStore'
import type { LauncherExecuteResult } from './types'
import { requestOpenLauncherHostSurface } from '../launcherHostSurfaceBridge'
import { useAppStore } from '../../store'
import type { LauncherItem } from './types'
import { getHostEditorActionItems } from './hostEditorActions'
import { isQuickEditorWindowOpen, showQuickEditorWindow } from '../windowManager/quickEditorWindow'
import { translate, type Locale } from '../../i18n'
import launcherHost from '../../i18n/locales/launcherHost'

type SystemPowerAction = 'restart' | 'shutdown' | 'lock-screen'

async function performSystemPowerAction(action: SystemPowerAction): Promise<LauncherExecuteResult> {
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('perform_system_power_action', { action })
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, message }
  }
}

function confirmSystemPowerAction(action: 'restart' | 'shutdown', locale: Locale): LauncherExecuteResult {
  return {
    ok: true,
    output: {
      choices: [
        {
          id: `confirm-${action}`,
          title: translate(locale, 'launcherHost', `${action}ConfirmTitle`),
          subtitle: translate(locale, 'launcherHost', 'powerConfirmHint'),
          tone: 'danger',
          primaryAction: () => performSystemPowerAction(action),
        },
        {
          id: `cancel-${action}`,
          title: translate(locale, 'launcherHost', 'powerCancel'),
          tone: 'muted',
          primaryAction: () => ({ ok: true, keepOpen: true }),
        },
      ],
    },
  }
}

export function getHostSystemPowerItems(): LauncherItem[] {
  return [
    {
      systemKey: 'host:system:restart',
      kind: 'host',
      display: {
        title: launcherHost.en.actionRestartTitle,
        titleI18n: { zh: launcherHost.zh.actionRestartTitle },
        subtitle: launcherHost.en.actionRestartSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionRestartSubtitle },
        icon: 'RotateCcw',
        aliases: ['restart', 'reboot', 'system restart', '重启', '重新启动'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['system-power'],
      execute: async (ctx) => confirmSystemPowerAction('restart', ctx.locale),
    },
    {
      systemKey: 'host:system:shutdown',
      kind: 'host',
      display: {
        title: launcherHost.en.actionShutdownTitle,
        titleI18n: { zh: launcherHost.zh.actionShutdownTitle },
        subtitle: launcherHost.en.actionShutdownSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionShutdownSubtitle },
        icon: 'Power',
        aliases: ['shutdown', 'shut down', 'power off', 'system shutdown', '关机', '关闭电脑'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['system-power'],
      execute: async (ctx) => confirmSystemPowerAction('shutdown', ctx.locale),
    },
    {
      systemKey: 'host:system:lock-screen',
      kind: 'host',
      display: {
        title: launcherHost.en.actionLockScreenTitle,
        titleI18n: { zh: launcherHost.zh.actionLockScreenTitle },
        subtitle: launcherHost.en.actionLockScreenSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionLockScreenSubtitle },
        icon: 'Lock',
        aliases: ['lock', 'lock screen', 'screen lock', '锁屏', '锁定'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['system-power'],
      execute: async () => performSystemPowerAction('lock-screen'),
    },
  ]
}

export function getHostPaneControlItems(): LauncherItem[] {
  return [
    {
      systemKey: 'host:view:plugins',
      kind: 'host',
      display: {
        title: launcherHost.en.actionPluginsTitle,
        titleI18n: { zh: launcherHost.zh.actionPluginsTitle },
        subtitle: launcherHost.en.actionPluginsSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionPluginsSubtitle },
        icon: 'Puzzle',
        aliases: ['plugin', 'plugins', 'extension', 'extensions', 'scripts', 'plugin manager', '插件', '扩展'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['settings'],
      legacyUsageKeys: ['show-plugins-page'],
      execute: async () => {
        await requestOpenLauncherHostSurface('system-plugins')
        return { ok: true, keepOpen: true }
      },
    },
    {
      systemKey: 'host:view:settings',
      kind: 'host',
      display: {
        title: launcherHost.en.actionSettingsTitle,
        titleI18n: { zh: launcherHost.zh.actionSettingsTitle },
        subtitle: launcherHost.en.actionSettingsSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionSettingsSubtitle },
        icon: 'Settings',
        aliases: ['setting', 'settings', 'preference', 'preferences', 'app settings', '设置', '偏好设置'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['settings'],
      legacyUsageKeys: ['show-settings-page'],
      execute: async () => {
        await requestOpenLauncherHostSurface('system-settings')
        return { ok: true, keepOpen: true }
      },
    },
    {
      systemKey: 'host:view:ai-settings',
      kind: 'host',
      display: {
        title: launcherHost.en.actionAiSettingsTitle,
        titleI18n: { zh: launcherHost.zh.actionAiSettingsTitle },
        subtitle: launcherHost.en.actionAiSettingsSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionAiSettingsSubtitle },
        icon: 'Settings',
        aliases: ['ChatGPT', 'AI settings', 'settings ai', 'AI services', 'AI 设置', '设置 AI', '人工智能设置', '人工智能 设置'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['settings'],
      // Keep equally matching tool titles ahead of this navigation shortcut.
      ranking: { scoreBias: -100 },
      execute: async () => {
        await requestOpenLauncherHostSurface('system-ai-settings')
        return { ok: true, keepOpen: true }
      },
    },
    // Pane split / new-pane live only on quick-editor-command
    // (see hostEditorActions). Global launcher should not expose panel controls.
    ...getHostEditorActionItems(),
    {
      systemKey: 'host:view:quick-editor',
      kind: 'host',
      display: {
        title: launcherHost.en.actionQuickEditorTitle,
        titleI18n: { zh: launcherHost.zh.actionQuickEditorTitle },
        subtitle: launcherHost.en.actionQuickEditorSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionQuickEditorSubtitle },
        icon: 'SquarePen',
        aliases: ['quick editor', 'editor', 'scratch', 'scratchpad', 'notepad', '编辑器', '快捷编辑', '记事本', '草稿'],
      },
      behavior: { type: 'perform' },
      surfaces: ['global-launcher'],
      requiredCapabilities: ['pane-actions'],
      execute: async () => {
        // Single-instance rule: if the editor lives in the detached window,
        // focus it instead of opening the surface.
        if (await isQuickEditorWindowOpen({ throwOnError: true })) {
          await showQuickEditorWindow()
          return { ok: true }
        }
        // A closed detached window may have a newer durable draft than this webview.
        await useQuickEditorStore.persist.rehydrate()
        useAppStore.getState().openLauncherHostSurface('quick-editor')
        return { ok: true, keepOpen: true }
      },
    },
  ]
}
