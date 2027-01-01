import { getPluginHostSdk, type PluginSettingsContribution, type PluginSettingsModalBodyProps } from '@hiven/plugin'
import { lazySurface } from '@hiven/plugin-ui'
import { DEFAULT_MAX_QUERY_HISTORY, DEFAULT_WEB_QUICK_OPEN_SETTINGS, type WebQuickOpenSettings } from './model'
import { importBrowserQueryHistory } from '../queryHistory'
import { CHROMIUM_SOURCE_ID } from '../browserProvider'

const renderFaviconCacheModal = lazySurface<PluginSettingsModalBodyProps<WebQuickOpenSettings>>(
  () => import('./FaviconCacheModal').then((module) => ({ default: module.FaviconCacheModal })),
)

const renderBrowserTabsConnectionModal = lazySurface<PluginSettingsModalBodyProps<WebQuickOpenSettings>>(
  () => import('./BrowserTabsConnectionModal').then((module) => ({ default: module.BrowserTabsConnectionModal })),
)

export const webOpenSettingsPresentation: Pick<PluginSettingsContribution<WebQuickOpenSettings>, 'modals' | 'schema'> = {
    modals: [
      {
        id: 'favicon-cache',
        title: 'Favicon Cache',
        titleI18n: { zh: '网站图标缓存' },
        component: renderFaviconCacheModal,
      },
      {
        id: 'browser-connection',
        title: 'Browser Connection',
        titleI18n: { zh: '浏览器连接' },
        component: renderBrowserTabsConnectionModal,
      },
    ],
    schema: {
      sections: [
        {
          id: 'general',
          title: 'General',
          titleI18n: { zh: '通用' },
          fields: [
            {
              kind: 'switch',
              key: 'enabled',
              icon: 'Power',
              label: 'Enable plugin',
              labelI18n: { zh: '启用插件' },
            },
            {
              kind: 'object-list',
              key: 'entries',
              label: 'Quick-open rules',
              labelI18n: { zh: '快开规则' },
              itemTitleKey: 'title',
              itemTagsKey: 'tags',
              preview: { templateKey: 'urlTemplate', placeholder: '{query}', encodeFlagKey: 'encodeQuery' },
              // Shipped rules follow the UI language until the user edits their text.
              localizedDefaults: Object.fromEntries(DEFAULT_WEB_QUICK_OPEN_SETTINGS.entries.map((entry) => [
                entry.id,
                {
                  title: { value: entry.title, textKey: `default.${entry.id}.title` },
                  placeholder: { value: entry.placeholder, textKey: `default.${entry.id}.placeholder` },
                },
              ])),
              addLabel: 'Add rule',
              addLabelI18n: { zh: '添加规则' },
              itemLabel: 'Rule',
              itemLabelI18n: { zh: '规则' },
              emptyText: 'No rules',
              emptyTextI18n: { zh: '暂无规则' },
              itemDefaults: {
                id: 'web',
                title: 'New rule',
                aliases: [],
                placeholder: '',
                urlTemplate: 'https://example.com/search?q={query}',
                encodeQuery: true,
                emptyQueryBehavior: 'block',
                matchPattern: '',
                recordQueryHistory: false,
                maxQueryHistory: DEFAULT_MAX_QUERY_HISTORY,
              },
              fields: [
                {
                  kind: 'text',
                  key: 'title',
                  label: 'Name',
                  labelI18n: { zh: '名称' },
                  placeholder: 'Google Search',
                  placeholderI18n: { zh: 'Google 搜索' },
                  group: 'Basic',
                  groupI18n: { zh: '基本' },
                },
                {
                  kind: 'string-list',
                  key: 'aliases',
                  label: 'Trigger words',
                  labelI18n: { zh: '触发词' },
                  placeholder: 'Add trigger word...',
                  placeholderI18n: { zh: '添加触发词…' },
                  rows: 2,
                  group: 'Basic',
                  groupI18n: { zh: '基本' },
                },
                {
                  kind: 'text',
                  key: 'placeholder',
                  label: 'Input placeholder',
                  labelI18n: { zh: '输入提示' },
                  placeholder: 'Search…',
                  placeholderI18n: { zh: '搜索内容…' },
                  group: 'Basic',
                  groupI18n: { zh: '基本' },
                },
                {
                  kind: 'text',
                  key: 'urlTemplate',
                  label: 'Address template',
                  labelI18n: { zh: '地址模板' },
                  description: 'Use {query}',
                  descriptionI18n: { zh: '可用 {query}' },
                  placeholder: 'https://www.google.com/search?q={query}',
                  placeholderI18n: { zh: 'https://www.google.com/search?q={query}' },
                  mono: true,
                  group: 'Open behavior',
                  groupI18n: { zh: '打开行为' },
                },
                {
                  kind: 'switch',
                  key: 'encodeQuery',
                  label: 'Encode query',
                  labelI18n: { zh: '编码输入内容' },
                  group: 'Open behavior',
                  groupI18n: { zh: '打开行为' },
                },
                {
                  kind: 'select',
                  key: 'emptyQueryBehavior',
                  label: 'Empty input',
                  labelI18n: { zh: '空输入时' },
                  options: [
                    { value: 'block', label: 'Block', labelI18n: { zh: '阻止打开' } },
                    { value: 'open', label: 'Open anyway', labelI18n: { zh: '仍然打开' } },
                  ],
                  group: 'Open behavior',
                  groupI18n: { zh: '打开行为' },
                },
                {
                  kind: 'switch',
                  key: 'recordQueryHistory',
                  label: 'Remember query history',
                  labelI18n: { zh: '记录参数历史' },
                  group: 'History',
                  groupI18n: { zh: '历史' },
                },
                {
                  kind: 'number',
                  key: 'maxQueryHistory',
                  label: 'History limit',
                  labelI18n: { zh: '历史条数上限' },
                  min: 1,
                  step: 1,
                  visibleWhen: { key: 'recordQueryHistory', equals: true },
                  group: 'History',
                  groupI18n: { zh: '历史' },
                },
                {
                  kind: 'text',
                  key: 'matchPattern',
                  label: 'Quick match pattern',
                  labelI18n: { zh: '快捷匹配正则' },
                  description: 'Open directly when matched',
                  descriptionI18n: { zh: '匹配时直接打开' },
                  placeholder: '^\\d{9}$',
                  placeholderI18n: { zh: '^\\d{9}$' },
                  mono: true,
                  group: 'Advanced',
                  groupI18n: { zh: '高级' },
                  groupCollapsed: true,
                },
              ],
            },
          ],
        },
        {
          id: 'browser',
          title: 'Browser connection',
          titleI18n: { zh: '浏览器连接' },
          fields: [
            {
              kind: 'modal',
              id: 'browser-connection',
              modalId: 'browser-connection',
              icon: 'Globe',
              label: 'Connection settings',
              labelI18n: { zh: '连接设置' },
              buttonLabel: 'Configure',
              buttonLabelI18n: { zh: '设置' },
            },
            {
              kind: 'action',
              id: 'browser-history-learning',
              icon: 'History',
              label: 'Import parameters from browser history',
              labelI18n: { zh: '从浏览历史导入参数' },
              buttonLabel: 'Read and import',
              buttonLabelI18n: { zh: '读取并导入' },
              requires: ['storage.private'],
              async run({ value, host, t, reportProgress }) {
                try {
                  let count = 0
                  reportProgress({ current: 0, label: t('queryHistory.learningProgress', { read: 0, learned: 0 }) })
                  await getPluginHostSdk().desktopTargets.bridge.importHistory(
                    CHROMIUM_SOURCE_ID,
                    async (history, received) => {
                      count += await importBrowserQueryHistory(host.storage, value.entries ?? [], history)
                      reportProgress({
                        current: received,
                        label: t('queryHistory.learningProgress', { read: received, learned: count }),
                      })
                    },
                  )
                  host.showMessage(
                    count > 0 ? t('queryHistory.learned', { count }) : t('queryHistory.noneLearned'),
                    count > 0 ? 'success' : 'info',
                  )
                } catch (error) {
                  host.showMessage(t('queryHistory.learnFailedDetail', {
                    error: error instanceof Error ? error.message : String(error),
                  }), 'error')
                }
              },
            },
          ],
        },
        {
          id: 'cache',
          title: 'Cache',
          titleI18n: { zh: '缓存' },
          fields: [
            {
              kind: 'modal',
              id: 'favicon-cache',
              modalId: 'favicon-cache',
              icon: 'Image',
              label: 'Favicon cache',
              labelI18n: { zh: '网站图标缓存' },
              buttonLabel: 'Manage',
              buttonLabelI18n: { zh: '管理' },
              requires: ['storage.private', 'storage.blob'],
            },
          ],
        },
      ],
    },
}
