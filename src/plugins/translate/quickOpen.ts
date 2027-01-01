import type { LauncherDynamicContext, LauncherItemContribution } from '@hiven/plugin'

export function buildTranslateQuickOpenItems(ctx: LauncherDynamicContext): LauncherItemContribution[] {
  const raw = ctx.query.trim()
  const match = /^(?:tr|fy|translate|翻译)\s+(.+)$/i.exec(raw)
  if (!match) return []
  const text = match[1].trim()
  if (!text) return []
  const preview = text.length > 60 ? `${text.slice(0, 60)}…` : text
  return [{
    id: 'translate.quick-open',
    surfaces: ['global-launcher'],
    display: {
      title: ctx.t('launcher.quickTitle', { text: preview }),
      subtitle: ctx.t('launcher.quickSubtitle'),
      icon: 'Languages',
      aliases: [raw, 'translate', 'tr', 'fy', '翻译'],
    },
    behavior: { type: 'perform' },
    execute(run) {
      run.api.openSurface('main', { initialText: text })
      return { ok: true, keepOpen: true }
    },
  }]
}
