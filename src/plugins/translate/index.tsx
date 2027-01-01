import { definePlugin, type PluginSettingsModalBodyProps, type PluginSettingsObjectListItemField, type PluginSurfaceProps } from '@hiven/plugin'
import { lazySurface } from '@hiven/plugin-ui'
import type { TranslateSettings } from './settings/model'
import { DEFAULT_TRANSLATE_SETTINGS } from './settings/model'
import { buildTranslateQuickOpenItems } from './quickOpen'

const renderTranslateSurface = lazySurface<PluginSurfaceProps<TranslateSettings>>(async () => {
  const module = await import('./surfaces/TranslateSurface')
  return { default: module.TranslateSurface }
})

const renderAiTranslateSettingsModal = lazySurface<PluginSettingsModalBodyProps<TranslateSettings>>(async () => {
  const module = await import('./settings/AiTranslateSettingsModal')
  return { default: module.AiTranslateSettingsModal }
})

const LANGUAGE_OPTIONS = [
  { label: 'Smart', labelI18n: { zh: '智能' }, value: 'smart' },
  { label: 'Chinese', labelI18n: { zh: '中文' }, value: 'zh' },
  { label: 'English', labelI18n: { zh: '英文' }, value: 'en' },
  { label: 'Japanese', labelI18n: { zh: '日文' }, value: 'ja' },
  { label: 'Korean', labelI18n: { zh: '韩文' }, value: 'ko' },
  { label: 'French', labelI18n: { zh: '法文' }, value: 'fr' },
  { label: 'German', labelI18n: { zh: '德文' }, value: 'de' },
  { label: 'Spanish', labelI18n: { zh: '西班牙文' }, value: 'es' },
]

const PROFILE_FIELDS: PluginSettingsObjectListItemField[] = [
  { key: 'name', label: 'Name', labelI18n: { zh: '名称' }, kind: 'text', group: 'Basic', groupI18n: { zh: '基本' } },
  {
    key: 'provider',
    label: 'Provider',
    labelI18n: { zh: '服务商' },
    kind: 'select',
    options: [
      { label: 'AI (system provider)', labelI18n: { zh: 'AI（系统服务商）' }, value: 'ai' },
      { label: 'Baidu Translate', labelI18n: { zh: '百度翻译' }, value: 'baidu' },
      { label: 'DeepL', value: 'deepl' },
      { label: 'Tencent Cloud', labelI18n: { zh: '腾讯云翻译' }, value: 'tencent' },
    ],
    group: 'Basic',
    groupI18n: { zh: '基本' },
  },
  {
    key: 'aiSettings',
    label: 'AI model & glossary',
    labelI18n: { zh: 'AI 模型与术语表' },
    kind: 'modal',
    modalId: 'ai-provider',
    buttonLabel: 'Configure',
    buttonLabelI18n: { zh: '配置' },
    requires: ['ai.use'],
    visibleWhen: { key: 'provider', equals: 'ai' },
    group: 'Basic',
    groupI18n: { zh: '基本' },
  },
  { key: 'enabled', label: 'Enabled', labelI18n: { zh: '启用' }, kind: 'switch', group: 'Basic', groupI18n: { zh: '基本' } },
  {
    key: 'appId',
    label: 'App ID',
    labelI18n: { zh: '应用 ID (App ID)' },
    kind: 'text',
    mono: true,
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    sensitive: true,
    visibleWhen: { key: 'provider', equals: 'baidu' },
  },
  {
    key: 'secret',
    label: 'Secret',
    labelI18n: { zh: '密钥 (Secret)' },
    kind: 'text',
    mono: true,
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    sensitive: true,
    visibleWhen: { key: 'provider', equals: 'baidu' },
  },
  {
    key: 'authKey',
    label: 'Auth Key',
    labelI18n: { zh: '认证密钥 (Auth Key)' },
    kind: 'text',
    mono: true,
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    sensitive: true,
    visibleWhen: { key: 'provider', equals: 'deepl' },
  },
  {
    key: 'endpoint',
    label: 'Endpoint',
    labelI18n: { zh: '接口地址 (Endpoint)' },
    kind: 'text',
    mono: true,
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    visibleWhen: { key: 'provider', equals: 'deepl' },
  },
  {
    key: 'secretId',
    label: 'SecretId',
    kind: 'text',
    mono: true,
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    sensitive: true,
    visibleWhen: { key: 'provider', equals: 'tencent' },
  },
  {
    key: 'secretKey',
    label: 'SecretKey',
    kind: 'text',
    mono: true,
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    sensitive: true,
    visibleWhen: { key: 'provider', equals: 'tencent' },
  },
  {
    key: 'region',
    label: 'Region',
    labelI18n: { zh: '地域' },
    kind: 'text',
    mono: true,
    placeholder: 'ap-guangzhou',
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    visibleWhen: { key: 'provider', equals: 'tencent' },
  },
  {
    key: 'endpoint',
    label: 'Endpoint',
    kind: 'text',
    mono: true,
    group: 'Credentials',
    groupI18n: { zh: '凭据' },
    visibleWhen: { key: 'provider', equals: 'tencent' },
  },
  {
    key: 'defaultTargetLang',
    label: 'Default target language',
    labelI18n: { zh: '默认目标语种' },
    kind: 'select',
    options: LANGUAGE_OPTIONS,
    group: 'Behavior',
    groupI18n: { zh: '行为' },
  },
  {
    key: 'monthlyLimitChars',
    label: 'Monthly character limit',
    labelI18n: { zh: '月度字符上限' },
    kind: 'number',
    min: 0,
    step: 1000,
    unit: 'chars',
    unitI18n: { zh: '字符' },
    group: 'Behavior',
    groupI18n: { zh: '行为' },
  },
]

export default definePlugin<TranslateSettings>({
  settings: {
    title: 'Translate',
    titleI18n: { zh: '翻译' },
    version: 6,
    defaultValue: DEFAULT_TRANSLATE_SETTINGS,
    modals: [
      { id: 'ai-glossary', title: 'Glossary', titleI18n: { zh: '术语表' }, component: renderAiTranslateSettingsModal },
      {
        id: 'ai-provider',
        title: 'AI model & glossary',
        titleI18n: { zh: 'AI 模型与术语表' },
        component: renderAiTranslateSettingsModal,
      },
    ],
    schema: {
      sections: [
        {
          id: 'defaults',
          title: 'Defaults',
          titleI18n: { zh: '默认设置' },
          fields: [
            {
              kind: 'select',
              key: 'defaultProfileId',
              label: 'Default profile',
              labelI18n: { zh: '默认配置组' },
              options: (DEFAULT_TRANSLATE_SETTINGS?.profiles ?? []).map((profile) => ({
                value: profile.id,
                label: profile.name,
              })),
              optionsFrom: {
                listKey: 'profiles',
                valueKey: 'id',
                labelKey: 'name',
              },
            },
            {
              kind: 'select',
              key: 'defaultTargetLang',
              label: 'Default target language',
              labelI18n: { zh: '默认目标语种' },
              options: LANGUAGE_OPTIONS,
            },
          ],
        },
        {
          id: 'profiles',
          title: 'API profiles',
          titleI18n: { zh: 'API 配置组' },
          fields: [
            {
              kind: 'object-list',
              key: 'profiles',
              label: 'API profiles',
              labelI18n: { zh: 'API 配置组' },
              itemLabel: 'Profile',
              itemLabelI18n: { zh: '配置组' },
              itemTitleKey: 'name',
              addLabel: 'Add profile',
              addLabelI18n: { zh: '添加配置组' },
              emptyText: 'No API profiles',
              emptyTextI18n: { zh: '暂无 API 配置组' },
              itemDefaults: {
                id: 'custom-profile',
                name: 'Custom Profile',
                provider: 'baidu',
                enabled: true,
                endpoint: '',
                appId: '',
                secret: '',
                authKey: '',
                secretId: '',
                secretKey: '',
                region: 'ap-guangzhou',
                defaultSourceLang: 'auto',
                defaultTargetLang: 'smart',
                monthlyLimitChars: 100000,
                usedCharsMonth: '',
                usedChars: 0,
              },
              fields: PROFILE_FIELDS,
            },
          ],
        },
      ],
    },
  },
  launcher: {
    dynamicItems: buildTranslateQuickOpenItems,
  },
  ui: {
    surfaces: [
      {
        id: 'main',
        kind: 'custom-view',
        title: 'Translate',
        titleI18n: { zh: '翻译' },
        icon: 'Languages',
        aliases: ['translate', 'translation', '翻译'],
        component: renderTranslateSurface,
        entry: {
          launcher: { surfaces: ['global-launcher'] },
          shortcutBindable: true,
          recommendedShortcut: 'CmdOrCtrl+Shift+T',
          shortcutInitialText: 'clipboard',
        },
        shell: {
          size: 'large' as const,
          inlineHeight: 640,
          resizable: true,
        },
      },
    ],
  },
})
