import { createElement, lazy, Suspense } from 'react'
import { type PluginDefinition, type PluginSurfaceProps, type LauncherDynamicContext, type LauncherItemContribution } from '@hiven/plugin'
import en from './locales/en.json'
import zh from './locales/zh.json'
import { convertUnitQuery } from './unitConversion'
import { parseChineseNumeralQuery } from './chineseNumeral'
import { parseRadixQuery } from './radixAnswer'
import { parseThousandsQuery } from './thousandsAnswer'

import {
  BaseConversionError,
  calculateExpression,
  calculateFormulaLines,
  calculateValue,
  convertBaseLines,
  safeCalculate,
  sumNumericTokens,
  type BaseConversionMode,
} from './mathCore'

const LazyCalculatorSurface = lazy(async () => {
  const module = await import('./CalculatorSurface')
  return { default: module.CalculatorSurface }
})

function CalculatorWorkspace(props: PluginSurfaceProps) {
  return createElement(
    Suspense,
    { fallback: null },
    createElement(LazyCalculatorSurface, { ...props, calculate: calculateExpression, calculateValue }),
  )
}

// ─── Plugin Definition ───────────────────────────────────────────────────────

function numberAnswerItem(id: string, title: string, subtitle?: string, text?: string): LauncherItemContribution {
  return {
    id,
    display: { title, subtitle, icon: 'Calculator' },
    behavior: { type: 'perform' },
    surfaces: ['global-launcher'],
    directAnswer: true,
    async execute(ctx) {
      if (text === undefined) return { ok: false, message: title }
      await ctx.api.copyText(text)
      return { ok: true, output: { choices: [{ id: 'copy', title: text, primaryAction: async () => { await ctx.api.copyText(text) } }] } }
    },
  }
}

const definition: PluginDefinition = {
  ui: {
    surfaces: [
      {
        id: 'main',
        kind: 'custom-view',
        title: en['surface.title'],
        titleI18n: { zh: zh['surface.title'], en: en['surface.title'] },
        icon: 'Calculator',
        aliases: ['calculator', 'calc', '计算器', '计算'],
        component: CalculatorWorkspace,
        entry: { launcher: { surfaces: ['global-launcher'] }, shortcutBindable: true },
        shell: {
          mode: 'command',
          size: 'small' as const,
          inlineHeight: 640,
          resizable: false,
        },
      },
    ],
  },
  tools: [
    {
      id: 'calculator.run',
      title: 'command.run.title',
      icon: 'Calculator',
      aliases: ['calc', 'formula'],
      inputPolicy: { mode: 'auto' },
      run(ctx) {
        return ctx.output.text(calculateFormulaLines(ctx.input.text))
      },
      surfaces: { launcher: { surfaces: ['quick-editor-command'] }, panel: true },
    },
    {
      id: 'calculator.sum',
      title: 'command.sum.title',
      icon: 'Sigma',
      aliases: ['sum', 'add', 'total'],
      inputPolicy: { mode: 'auto' },
      run(ctx) {
        return ctx.output.replaceActiveText(sumNumericTokens(ctx.input.text))
      },
      surfaces: { launcher: { surfaces: ['quick-editor-command'] }, panel: true },
    },
    {
      id: 'calculator.base',
      title: 'command.base.title',
      icon: 'Binary',
      aliases: ['decimal', 'binary', 'hex', 'hex-convert'],
      inputPolicy: { mode: 'auto' },
      requireParamSelection: true,
      params: [
        {
          key: 'mode',
          label: 'param.base.mode.label',
          type: 'single-select',
          options: [
            { label: 'param.base.mode.option.dec2hex.label', value: 'dec2hex' },
            { label: 'param.base.mode.option.hex2dec.label', value: 'hex2dec' },
            { label: 'param.base.mode.option.dec2bin.label', value: 'dec2bin' },
            { label: 'param.base.mode.option.bin2dec.label', value: 'bin2dec' },
          ],
          default: 'dec2hex',
        },
      ],
      run(ctx) {
        try {
          return ctx.output.replaceActiveText(convertBaseLines(
            ctx.input.text,
            (ctx.params.mode ?? 'dec2hex') as BaseConversionMode,
          ))
        } catch (error: unknown) {
          if (error instanceof BaseConversionError) {
            return ctx.output.error(ctx.t(`error.base.${error.kind}`, { value: error.value }))
          }
          return ctx.output.error(ctx.t('error.convert', { message: error instanceof Error ? error.message : String(error) }))
        }
      },
      surfaces: { launcher: { surfaces: ['quick-editor-command'] }, panel: true },
    },
  ],
  launcher: {
    dynamicItems(ctx: LauncherDynamicContext): LauncherItemContribution[] {
      const input = ctx.query
      const thousands = parseThousandsQuery(input)
      if (thousands) {
        return [thousands.ok
          ? numberAnswerItem('thousands-answer', thousands.text, undefined, thousands.text)
          : numberAnswerItem('thousands-answer-error', ctx.t(`thousands.error.${thousands.error}`))]
      }
      const chinese = parseChineseNumeralQuery(input)
      if (chinese) {
        return [chinese.ok
          ? numberAnswerItem('chinese-number', `${input.trim()} = ${chinese.text}`, undefined, chinese.text)
          : numberAnswerItem('chinese-number-error', ctx.t(`chinese.error.${chinese.error}`))]
      }
      const radix = parseRadixQuery(input)
      if (radix) {
        if (!radix.ok) return [numberAnswerItem('radix-answer-error', ctx.t(`radix.error.${radix.error}`))]
        const text = radix.answers.length === 1
          ? radix.answers[0].text
          : radix.answers.map((answer) => `${ctx.t(`radix.base.${answer.base}`)}: ${answer.text}`).join('\n')
        return [numberAnswerItem(
          'radix-answer',
          `${input.trim()} = ${radix.answers.map((answer) => answer.text).join(' · ')}`,
          undefined,
          text,
        )]
      }
      const conversion = convertUnitQuery(input)
      if (conversion) {
        if (!conversion.ok) {
          const message = ctx.t(`units.error.${conversion.error}`)
          return [{
            id: 'unit-conversion-error',
            display: { title: message, icon: 'Calculator' },
            behavior: { type: 'perform' },
            surfaces: ['global-launcher'],
            directAnswer: true,
            execute: () => ({ ok: false, message }),
          }]
        }
        return [{
          id: 'unit-conversion',
          display: {
            title: `${input.trim()} ${conversion.approximate ? '≈' : '='} ${conversion.text}`,
            icon: 'Calculator',
          },
          behavior: { type: 'perform' },
          surfaces: ['global-launcher'],
          directAnswer: true,
          async execute(ctx2) {
            await ctx2.api.copyText(conversion.text)
            return { ok: true, output: { choices: [{ id: 'copy', title: conversion.text, primaryAction: async () => { await ctx2.api.copyText(conversion.text) } }] } }
          },
        }]
      }
      const result = safeCalculate(input)
      if (result === null) return []
      return [{
        id: 'calc-result',
        display: { title: `${input.trim()} = ${result}`, subtitle: input, icon: 'Calculator' },
        behavior: { type: 'perform' },
        surfaces: ['global-launcher'],
        directAnswer: true,
        executeWithParams(ctx2) {
          ctx2.api.openSurface('main', { initialText: input })
          return { ok: true, keepOpen: true }
        },
        async execute(ctx2) {
          await ctx2.api.copyText(result)
          return { ok: true, output: { choices: [{ id: 'copy', title: result, primaryAction: async () => { await ctx2.api.copyText(result) } }] } }
        },
      }]
    },
  },
}

export default definition
