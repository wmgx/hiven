import { definePlugin } from '@hiven/plugin'
import { SUMMARY_LANGUAGES, SUMMARY_POINT_LIMITS, SummaryError, type SummaryLanguage, type SummaryPointLimit } from './prompt'
import { streamSummary } from './stream'

export default definePlugin({
  tools: [{
    id: 'summarize',
    title: 'tool.title',
    subtitle: 'tool.description',
    icon: 'ListCollapse',
    aliases: ['summary', 'summarize', 'ai writing', '摘要', '总结', 'AI 写作'],
    inputPolicy: { mode: 'auto' },
    // The command page discloses the target before an explicit send.
    aiSend: { capabilities: ['text.generate'], inputModalities: ['text'] },
    policy: { effect: 'external-write' },
    params: [{
      key: 'maxPoints',
      label: 'param.points',
      type: 'single-select',
      default: '5',
      options: SUMMARY_POINT_LIMITS.map((value) => ({ value: String(value), label: `points.${value}` })),
    }, {
      key: 'language',
      label: 'param.language',
      type: 'single-select',
      default: 'auto',
      options: SUMMARY_LANGUAGES.map((value) => ({ value, label: `language.${value}` })),
    }],
    // Quick Editor output would replace the draft; the summary is a Global Launcher command.
    surfaces: { launcher: { surfaces: ['global-launcher'] } },
    async run(ctx) {
      const text = ctx.input.text
      if (!text.trim()) return ctx.output.error(ctx.t('error.input'))
      const maxPoints = Number(ctx.params.maxPoints) as SummaryPointLimit
      const rawLang = String(ctx.params.language ?? 'auto')
      const language: SummaryLanguage = (SUMMARY_LANGUAGES as readonly string[]).includes(rawLang) ? rawLang as SummaryLanguage : 'auto'
      const approval = await ctx.aiSend.request({
        commandId: 'summarize',
        label: ctx.t('tool.title'),
        text,
        preflight: { capabilities: ['text.generate'], inputModalities: ['text'] },
      })
      // Cancelled or unavailable: the host has already shown why.
      if (!approval) return ctx.output.error(ctx.t('error.cancelled'))
      if (!approval.selection.providerId || !approval.selection.agentId) return ctx.output.error(ctx.t('error.unavailable'))
      const selection = {
        providerId: approval.selection.providerId,
        agentId: approval.selection.agentId,
        effort: approval.selection.effort,
      }
      try {
        const summary = await streamSummary(ctx.ai, text, maxPoints, selection, ctx.signal, (partial) => ctx.progress(partial, { format: 'markdown' }), language)
        return ctx.output.text(summary, { format: 'markdown' })
      } catch (error) {
        if (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
          return ctx.output.error(ctx.t('error.cancelled'))
        }
        if (error instanceof SummaryError) {
          return ctx.output.error(ctx.t(`error.${error.code}`))
        }
        const detail = error instanceof Error && error.message.trim() ? error.message.trim() : ''
        return ctx.output.error(detail || ctx.t('error.provider'))
      }
    },
  }],
})
