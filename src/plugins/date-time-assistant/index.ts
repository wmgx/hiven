import { createElement, lazy, Suspense } from 'react'
import { definePlugin, type LauncherDynamicContext, type LauncherItemContribution, type PluginSurfaceProps, type PluginToolSurfaces } from '@hiven/plugin'
import en from './locales/en.json'
import zh from './locales/zh.json'
import { parseRelativeTimeAnswer } from './relativeTimeAnswer'
import { parseCronAnswer } from './cronAnswer'
import { parseTimeZoneAnswer } from './timeZoneAnswer'
import {
  convertForSurface,
  convertTimestampText,
  formatOffsetLabel,
  parseDateForTimestampSuggestions,
  parseDateTimeQuery,
  parseNowExpression,
  resultKindLabel,
  TimestampConversionError,
} from './timestampCore'

export { convertForSurface }

const LazyDateTimeSurface = lazy(async () => {
  const module = await import('./DateTimeSurface')
  return { default: module.DateTimeSurface }
})

function DateTimeWorkspace(props: PluginSurfaceProps) {
  return createElement(
    Suspense,
    {
      fallback: createElement(
        'section',
        { className: 'date-time-surface date-time-surface__loading', role: 'status' },
        props.t('surface.loading'),
      ),
    },
    createElement(LazyDateTimeSurface, {
      ...props,
      defaultOffset: formatOffsetLabel(-new Date().getTimezoneOffset()),
      convert: convertForSurface,
    }),
  )
}

const WORKSPACE_SHELL = {
  mode: 'command' as const,
  size: 'small' as const,
  inlineHeight: 420,
}

const WORKSPACE_ROUTES: { id: string; title: string; aliases: string[] }[] = [
  {
    id: 'timestamp-to-datetime',
    title: 'route.timestampToDate',
    aliases: ['timestamp to date', 'timestamp to datetime', 'unix to date', '时间戳转日期', '时间戳转日期时间'],
  },
  {
    id: 'datetime-to-timestamp',
    title: 'route.dateToTimestamp',
    aliases: ['date to timestamp', 'datetime to timestamp', 'date to unix', '日期转时间戳', '日期时间转时间戳'],
  },
]

const EDITOR_TOOL_SURFACES: PluginToolSurfaces = {
  launcher: { surfaces: ['quick-editor-command'] },
  panel: true,
}

const TIMESTAMP_PARAMS = [
  {
    key: 'unit',
    label: 'param.unit.label',
    type: 'single-select' as const,
    options: [
      { label: 'param.unit.option.ms.label', value: 'ms' },
      { label: 'param.unit.option.s.label', value: 's' },
    ],
    default: 'ms',
  },
  {
    key: 'overwrite',
    label: 'param.overwrite.label',
    type: 'single-select' as const,
    options: [
      { label: 'param.overwrite.option.yes.label', value: 'yes' },
      { label: 'param.overwrite.option.no.label', value: 'no' },
    ],
    default: 'yes',
  },
]

export const dateTimeAssistantPlugin = definePlugin({
  ui: {
    surfaces: [
      {
        id: 'main',
        kind: 'custom-view',
        title: en['surface.title'],
        titleI18n: { zh: zh['surface.title'] },
        icon: 'Clock',
        aliases: ['date time', 'datetime', 'timestamp', 'unix time', '日期时间', '时间戳', '日期换算'],
        textMatch: (text) => /^\s*(?:\d{10}|\d{13}|\d{4}-\d{1,2}-\d{1,2})/.test(text),
        component: DateTimeWorkspace,
        entry: {
          launcher: { surfaces: ['global-launcher'] },
          shortcutBindable: true,
        },
        shell: WORKSPACE_SHELL,
      },
      ...WORKSPACE_ROUTES.map((route) => ({
        id: route.id,
        kind: 'custom-view' as const,
        title: en['surface.title'],
        titleI18n: { zh: zh['surface.title'] },
        icon: 'Clock',
        component: DateTimeWorkspace,
        entry: { launcher: false },
        shell: WORKSPACE_SHELL,
      })),
    ],
  },
  tools: [
    {
      id: 'timestamp.run',
      title: 'command.timestamp.title',
      icon: 'Clock',
      aliases: ['ts', '时间戳', 'unix-time', 'epoch', 'date-convert'],
      inputPolicy: { mode: 'auto' },
      accepts: { kinds: ['timestamp'], aliases: ['ts', '时间戳'] },
      params: TIMESTAMP_PARAMS,
      run(ctx) {
        try {
          return ctx.output.replaceActiveText(convertTimestampText(ctx.input.text, ctx.params, ctx.input.source === 'all'))
        } catch (error) {
          const value = error instanceof TimestampConversionError ? error.value : ctx.input.text.trim()
          return ctx.output.error(ctx.t('error.invalidDate', { value }))
        }
      },
      surfaces: EDITOR_TOOL_SURFACES,
    },
  ],
  launcher: {
    items: [...WORKSPACE_ROUTES.map((route): LauncherItemContribution => ({
      id: `open-${route.id}`,
      display: {
        title: route.title,
        icon: 'Clock',
        aliases: route.aliases,
      },
      behavior: { type: 'perform' as const },
      surfaces: ['global-launcher' as const],
      execute(execution) {
        execution.api.openSurface(route.id, { initialText: execution.input?.text })
        return { ok: true as const, keepOpen: true }
      },
    }))],
    dynamicItems(ctx: LauncherDynamicContext): LauncherItemContribution[] {
      const input = ctx.query
      if (!input) return []
      const now = new Date()
      const relative = parseRelativeTimeAnswer(input, now)
      if (relative) {
        if (!relative.ok) return [{
          id: 'dt-relative-error', display: { title: ctx.t(`relative.error.${relative.error}`), icon: 'Clock' },
          behavior: { type: 'perform' }, surfaces: ['global-launcher'], directAnswer: true,
          execute() { return { ok: false, message: ctx.t(`relative.error.${relative.error}`) } },
        }]
        const value = relative.value
        const base = ctx.t('relative.base', { time: value.base, zone: value.zone })
        // Copy this explicit displayed base and result together, rather than
        // silently moving the reference time when the user activates the answer.
        const copied = `${input.trim()} → ${value.target} (${value.zone}) · ${base}`
        return [{
          id: 'dt-relative-answer', display: { title: `${input.trim()} → ${value.target}`, subtitle: base, icon: 'Clock' },
          behavior: { type: 'perform' }, surfaces: ['global-launcher'], directAnswer: true,
          async execute(execution) { await execution.api.copyText(copied); return { ok: true } },
        }]
      }
      const cron = parseCronAnswer(input, now)
      if (cron) {
        if (!cron.ok) return [{
          id: 'dt-cron-error', display: { title: ctx.t(`cron.error.${cron.error}`), icon: 'Clock' },
          behavior: { type: 'perform' }, surfaces: ['global-launcher'], directAnswer: true,
          execute() { return { ok: false, message: ctx.t(`cron.error.${cron.error}`) } },
        }]
        const value = cron.value
        const description = value.everyMinutes !== undefined
          ? ctx.t('cron.everyMinutes', { count: value.everyMinutes })
          : ctx.t('cron.fields', { minute: value.fields[0], hour: value.fields[1], day: value.fields[2], month: value.fields[3], weekday: value.fields[4] })
        const next = ctx.t('cron.next', { time: value.next, zone: value.zone })
        return [{
          id: 'dt-cron-answer', display: { title: next, subtitle: description, icon: 'Clock' },
          behavior: { type: 'perform' }, surfaces: ['global-launcher'], directAnswer: true,
          async execute(execution) {
            // The suggestion may have been idle across its next occurrence. Keep
            // its displayed zone, but recompute against the time of activation.
            const fresh = parseCronAnswer(input, new Date(), value.zone)
            if (!fresh?.ok) return { ok: false, message: ctx.t(`cron.error.${fresh?.error ?? 'syntax'}`) }
            const freshNext = ctx.t('cron.next', { time: fresh.value.next, zone: fresh.value.zone })
            await execution.api.copyText(`${fresh.value.expression} · ${description} · ${freshNext}`)
            return { ok: true }
          },
        }]
      }
      const zoneResult = parseTimeZoneAnswer(input, now)
      if (zoneResult) {
        if (!zoneResult.ok) return [{
          id: 'dt-zone-error',
          display: { title: ctx.t(`zone.error.${zoneResult.error}`), icon: 'Clock' },
          behavior: { type: 'perform' }, surfaces: ['global-launcher'], directAnswer: true,
          execute() { return { ok: false, message: ctx.t(`zone.error.${zoneResult.error}`) } },
        }]
        const value = zoneResult.value
        const summary = value.targets.map((target) => {
          const delta = target.dayDelta ? ` (${ctx.t('zone.dayDelta', { count: `${target.dayDelta > 0 ? '+' : ''}${target.dayDelta}` })})` : ''
          return `${ctx.t(`zone.${target.key}`)} ${target.time}${delta}`
        }).join(' · ')
        const source = `${value.sourceDate} ${value.sourceTime} ${value.zone} (${formatOffsetLabel(value.offsetMinutes)})`
        const copied = `${source} → ${value.targets.map((target) => `${ctx.t(`zone.${target.key}`)} ${target.date} ${target.time}`).join(' · ')}`
        return [{
          id: 'dt-zone-answer',
          display: { title: summary, subtitle: source, icon: 'Clock' },
          behavior: { type: 'perform' }, surfaces: ['global-launcher'], directAnswer: true,
          async execute(execution) {
            await execution.api.copyText(copied)
            return { ok: true, output: { choices: [{ id: 'copy', title: copied, primaryAction: async () => { await execution.api.copyText(copied) } }] } }
          },
        }]
      }
      const parsed = parseDateTimeQuery(input, now)
      const dateTimestampResults = parseDateForTimestampSuggestions(input)
      if (!parsed && dateTimestampResults.length === 0) return []

      // "now" expressions produce multiple items (timestamp + datetime)
      const nowParsed = parseNowExpression(input, now)
      if (nowParsed) {
        const separatorIndex = nowParsed.value.indexOf(' | ')
        if (separatorIndex >= 0) {
          const timestampValue = nowParsed.value.slice(0, separatorIndex)
          const dateTimeValue = nowParsed.value.slice(separatorIndex + 3)
          const trimmed = input.trim()
          return [
            {
              id: 'dt-now-timestamp',
              display: { title: `${trimmed} -> ${timestampValue}`, subtitle: resultKindLabel('timestamp', ctx.t), icon: 'Clock' },
              behavior: { type: 'perform' },
              surfaces: ['global-launcher'],
              directAnswer: true,
              async execute(ctx2) {
                await ctx2.api.copyText(timestampValue)
                return { ok: true, output: { choices: [{ id: 'copy', title: timestampValue, primaryAction: async () => { await ctx2.api.copyText(timestampValue) } }] } }
              },
            },
            {
              id: 'dt-now-datetime',
              display: { title: `${trimmed} -> ${dateTimeValue}`, subtitle: resultKindLabel('datetime', ctx.t), icon: 'Clock' },
              behavior: { type: 'perform' },
              surfaces: ['global-launcher'],
              directAnswer: true,
              async execute(ctx2) {
                await ctx2.api.copyText(dateTimeValue)
                return { ok: true, output: { choices: [{ id: 'copy', title: dateTimeValue, primaryAction: async () => { await ctx2.api.copyText(dateTimeValue) } }] } }
              },
            },
          ]
        }
      }

      if (dateTimestampResults.length > 0) {
        const trimmed = input.trim()
        return dateTimestampResults.map((result, index) => ({
          id: `dt-date-timestamp-${index}`,
          display: { title: `${trimmed} -> ${result.display}`, subtitle: resultKindLabel(result.kind, ctx.t), icon: 'Clock' },
          behavior: { type: 'perform' },
          surfaces: ['global-launcher'],
          directAnswer: true,
          async execute(ctx2) {
            await ctx2.api.copyText(result.value)
            return { ok: true, output: { choices: [{ id: 'copy', title: result.value, primaryAction: async () => { await ctx2.api.copyText(result.value) } }] } }
          },
        }))
      }

      // Single result (timestamp conversion, date offset, tomorrow, etc.)
      if (!parsed) return []
      const trimmed = input.trim()
      return [{
        id: 'dt-result',
        display: { title: `${trimmed} -> ${parsed.display}`, subtitle: resultKindLabel(parsed.kind, ctx.t), icon: 'Clock' },
        behavior: { type: 'perform' },
        surfaces: ['global-launcher'],
        directAnswer: true,
        async execute(ctx2) {
          await ctx2.api.copyText(parsed.value)
          return { ok: true, output: { choices: [{ id: 'copy', title: parsed.value, primaryAction: async () => { await ctx2.api.copyText(parsed.value) } }] } }
        },
      }]
    },
  },
})

export default dateTimeAssistantPlugin
