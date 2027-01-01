import { useQuickEditorStore } from '../quickEditor/quickEditorStore'
import { detectEditorLanguage } from '../languageDetector'
import { EDITOR_LANGUAGE_OPTIONS } from '../languageOptions'
import launcherHost from '../../i18n/locales/launcherHost'
import type { LauncherItem, LauncherParamOption } from './types'

const LANGUAGE_OPTIONS: LauncherParamOption[] = [
  { label: launcherHost.en.langAutoDetect, value: 'auto', labelI18n: { zh: launcherHost.zh.langAutoDetect } },
  ...EDITOR_LANGUAGE_OPTIONS,
]

const EDITOR_LANGUAGE_VALUES = new Set(
  EDITOR_LANGUAGE_OPTIONS.map((option) => option.value),
)

function setQuickEditorLanguage(requested: unknown): void {
  const language = String(requested ?? 'auto')
  const store = useQuickEditorStore.getState()
  if (language === 'auto') {
    store.setDetectedLanguage(detectEditorLanguage(store.text, { allowShortStrongSignals: true }))
    return
  }
  const normalized = EDITOR_LANGUAGE_VALUES.has(language) ? language : 'plaintext'
  store.setLanguage(normalized)
}

export function getHostEditorActionItems(): LauncherItem[] {
  return [
    {
      systemKey: 'host:pane:split-right',
      kind: 'host',
      display: {
        title: launcherHost.en.actionSplitRightTitle,
        titleI18n: { zh: launcherHost.zh.actionSplitRightTitle },
        subtitle: launcherHost.en.actionSplitRightSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionSplitRightSubtitle },
        icon: 'PanelRight',
        aliases: ['split', 'split right', 'pane right', '右侧分栏', '分栏'],
      },
      behavior: { type: 'perform' },
      surfaces: ['quick-editor-command'],
      requiredCapabilities: ['pane-actions'],
      execute: async () => {
        useQuickEditorStore.getState().createPane({ direction: 'right' })
        return { ok: true }
      },
    },
    {
      systemKey: 'host:pane:split-down',
      kind: 'host',
      display: {
        title: launcherHost.en.actionSplitDownTitle,
        titleI18n: { zh: launcherHost.zh.actionSplitDownTitle },
        subtitle: launcherHost.en.actionSplitDownSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionSplitDownSubtitle },
        icon: 'PanelBottom',
        aliases: ['split', 'split down', 'pane down', '向下分栏', '分栏'],
      },
      behavior: { type: 'perform' },
      surfaces: ['quick-editor-command'],
      requiredCapabilities: ['pane-actions'],
      execute: async () => {
        useQuickEditorStore.getState().createPane({ direction: 'bottom' })
        return { ok: true }
      },
    },
    {
      systemKey: 'host:pane:set-language',
      kind: 'host',
      display: {
        title: launcherHost.en.actionSetLanguageTitle,
        titleI18n: { zh: launcherHost.zh.actionSetLanguageTitle },
        subtitle: launcherHost.en.actionSetLanguageSubtitle,
        subtitleI18n: { zh: launcherHost.zh.actionSetLanguageSubtitle },
        icon: 'Languages',
        aliases: ['language', 'set-language', '语言'],
      },
      behavior: { type: 'perform' },
      surfaces: ['quick-editor-command'],
      requiredCapabilities: ['pane-actions', 'parameter-customization'],
      legacyUsageKeys: ['core-pane.set-language'],
      params: [
        {
          key: 'language',
          label: launcherHost.en.paramLanguageLabel,
          labelI18n: { zh: launcherHost.zh.paramLanguageLabel },
          type: 'single-select',
          options: LANGUAGE_OPTIONS,
          default: 'auto',
          required: true,
        },
      ],
      requireParamSelection: true,
      execute: async () => {
        setQuickEditorLanguage('auto')
        return { ok: true }
      },
      executeWithParams: async (_ctx, params) => {
        setQuickEditorLanguage(params.language)
        return { ok: true }
      },
    },
  ]
}
