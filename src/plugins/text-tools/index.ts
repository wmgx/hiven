import en from './locales/en.json'
import zh from './locales/zh.json'
import { definePlugin, getPluginHostSdk, type LauncherDynamicContext, type LauncherItemContribution, type PluginSurfaceProps } from '@hiven/plugin'
import { lazySurface } from '@hiven/plugin-ui'
import { additionalTools } from './additionalTools'
import { lineTools } from './line/tools'
import { cursorTools } from './json/cursorTools'
import { jsonTools } from './json/tools'
import { encodeTools } from './encode/tools'
import { formatTools } from './format/tools'
import { hashTools } from './hash/tools'
import { pathTools } from './paths/tools'

const LazyBase64Surface = lazySurface<PluginSurfaceProps>(async () => {
  const module = await import('./encode/Base64Surface')
  return { default: module.Base64Surface }
})

const LazyJsonExpressionSurface = lazySurface<PluginSurfaceProps>(async () => {
  const module = await import('./json/JsonExpressionSurface')
  return { default: module.JsonExpressionSurface }
})

const LazyUrlQuerySurface = lazySurface<PluginSurfaceProps>(async () => {
  const module = await import('./json/UrlQuerySurface')
  return { default: module.UrlQuerySurface }
})

export default definePlugin({
  tools: [...lineTools, ...jsonTools, ...encodeTools, ...formatTools, ...hashTools, ...pathTools, ...additionalTools, ...cursorTools],
  launcher: {
    dynamicItems(ctx: LauncherDynamicContext): LauncherItemContribution[] {
      const candidate = ctx.query.trim()
      if (!candidate || candidate.includes('\n')) return []
      const cleaned = getPluginHostSdk().kits.textTransforms.cleanTrackedUrl(candidate)
      if (!cleaned.ok || !cleaned.changed) return []
      const removedSummary = cleaned.removed.slice(0, 4).join(', ')
      const more = cleaned.removed.length > 4 ? ` +${cleaned.removed.length - 4}` : ''
      return [{
        id: 'url.clean-tracking.instant',
        surfaces: ['global-launcher'],
        directAnswer: true,
        accepts: { kinds: ['url'] },
        display: {
          title: cleaned.url,
          subtitle: ctx.t('cleanUrl.removed', { params: `${removedSummary}${more}` }),
          icon: 'Link',
          kindLabel: ctx.t('cleanUrl.kindLabel'),
          aliases: [candidate, 'clean url', 'utm', '清理链接', '去除追踪参数'],
        },
        behavior: { type: 'perform' },
        async execute(run) {
          await run.api.copyText(cleaned.url)
          return { ok: true }
        },
      }]
    },
  },
  ui: { surfaces: [{
    id: 'base64', kind: 'custom-view', title: en['base64.title'], titleI18n: { zh: zh['base64.title'] }, icon: 'Binary',
    aliases: ['base64 encode', 'base64 decode', 'b64', '图片 Base64', 'Base64 编码', 'Base64 解码'], component: LazyBase64Surface,
    entry: { launcher: { surfaces: ['global-launcher'] }, shortcutBindable: true },
    shell: { mode: 'command', size: 'small' as const, inlineHeight: 640, resizable: false },
  }, {
    id: 'json-expression', kind: 'custom-view', title: en['expression.title'], titleI18n: { zh: zh['expression.title'] }, icon: 'Braces',
    aliases: ['json expression', 'JSON 表达式'], component: LazyJsonExpressionSurface,
    entry: { launcher: { surfaces: ['global-launcher'] }, shortcutBindable: true },
    shell: { size: 'large' as const, inlineHeight: 620, resizable: true },
  }, {
    id: 'url-query', kind: 'custom-view', title: en['urlQuery.title'], titleI18n: { zh: zh['urlQuery.title'] }, icon: 'Link',
    aliases: ['edit URL parameters', 'URL query editor', '编辑 URL 参数'],
    component: LazyUrlQuerySurface,
    entry: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, shortcutBindable: true },
    shell: { size: 'medium' as const, inlineHeight: 640, resizable: true },
  }] },
})
