import { definePlugin, type PluginSurfaceProps } from '@hiven/plugin'
import { lazySurface } from '@hiven/plugin-ui'
import en from './locales/en.json'
import zh from './locales/zh.json'

const renderTextExplodeSurface = lazySurface<PluginSurfaceProps>(async () => {
  const module = await import('./surfaces/TextExplodeSurface')
  return { default: module.TextExplodeSurface }
})

export default definePlugin({
  ui: {
    surfaces: [
      {
        id: 'main',
        kind: 'custom-view',
        title: en['surface.title'],
        titleI18n: { zh: zh['surface.title'] },
        icon: 'Bomb',
        aliases: ['explode', 'split text', 'big bang', '大爆炸', '拆词', '拆分', '炸开'],
        textMatch: (text) => text.trim().length > 2 && text.length <= 2000,
        component: renderTextExplodeSurface,
        entry: {
          launcher: { surfaces: ['global-launcher'] },
        },
        // Inline content shrinks to fit, capped at 480px.
        shell: {
          size: 'medium' as const,
          inlineHeight: 480,
        },
      },
    ],
  },
})
