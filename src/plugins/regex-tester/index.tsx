/**
 * First-party Regex Tester plugin.
 *
 * Regex tester as a single launcher-entered surface (no pane panel).
 */

import { definePlugin, type PluginSurfaceProps } from '@hiven/plugin'
import { lazySurface } from '@hiven/plugin-ui'
import en from './locales/en.json'
import zh from './locales/zh.json'

const renderRegexTesterSurface = lazySurface<PluginSurfaceProps>(async () => {
  const module = await import('./RegexTesterViews')
  return { default: module.RegexTesterSurface }
})

const WORKSPACE_SHELL = {
  size: 'large' as const,
  inlineHeight: 620,
  resizable: true,
}

export const regexTesterPlugin = definePlugin({
  ui: {
    surfaces: [
      {
        id: 'main',
        kind: 'custom-view',
        title: en['surface.title'],
        titleI18n: { zh: zh['surface.title'] },
        icon: 'Regex',
        aliases: ['regex', 'regexp', 'regular expression', '正则', '正则表达式', 'regex test', 'regex match', 'test regex', 'regular expression tester', '正则测试', '正则匹配'],
        component: renderRegexTesterSurface,
        entry: { launcher: { surfaces: ['global-launcher'] }, shortcutBindable: true },
        shell: WORKSPACE_SHELL,
      },
    ],
  },
})

export default regexTesterPlugin
