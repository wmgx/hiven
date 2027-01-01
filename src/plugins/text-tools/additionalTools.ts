import { getPluginHostSdk, type PluginToolContribution } from '@hiven/plugin'
import { cleanInvisibleCharacters } from './line/cleanInvisibleCharacters'
import { cleanAgentText } from './line/cleanAgentText'
import { duplicateLineReport, findDuplicateLines } from './line/core'
import { isJson } from './json/jsonLight'
import { inferJsonType, JsonTypeInferenceError } from './json/jsonTypeInference'

export const additionalTools: PluginToolContribution[] = ([
  {
    id: 'line-tools.clean-invisible-characters', title: 'invisibleCharacters.title', icon: 'RemoveFormatting',
    run(ctx) { return ctx.output.text(cleanInvisibleCharacters(ctx.input.text).text) },
  },
  {
    id: 'line-tools.markdown-plain-text', title: 'markdownPlain.title', icon: 'FileText',
    aliases: ['markdown plain text', 'Markdown 转纯文本'],
    async run(ctx) {
      try {
        const { runMarkdownPlain } = await import('./line/markdownPlainExecution')
        return ctx.output.text(await runMarkdownPlain(ctx.input.text, ctx.t('markdownPlain.image')))
      } catch (error) {
        return ctx.output.error(ctx.t(error instanceof Error ? error.message : 'markdownPlain.failed'))
      }
    },
  },
  {
    id: 'line-tools.clean-agent-text', title: 'cleanAgent.title', icon: 'RemoveFormatting',
    params: [{ key: 'includeAscii', label: 'cleanAgent.includeAscii', type: 'boolean', default: false }],
    run(ctx) { return ctx.output.text(cleanAgentText(ctx.input.text, ctx.params.includeAscii === true)) },
  },
  {
    id: 'line-tools.find-duplicates', title: 'duplicates.title', icon: 'Copy',
    params: [
      { key: 'ignoreCase', label: 'param.ignoreCase', type: 'boolean', default: false },
      { key: 'trim', label: 'param.cleanList.trim', type: 'boolean', default: false },
    ],
    run(ctx) { return ctx.output.text(duplicateLineReport(findDuplicateLines(ctx.input.text, { ignoreCase: ctx.params.ignoreCase === true, trim: ctx.params.trim === true }))) },
  },
  {
    id: 'url.clean-tracking', title: 'cleanUrl.title', icon: 'Link',
    aliases: ['clean url', 'strip utm', 'remove tracking', '清理链接', '去除追踪参数', '清理网址'],
    textMatch: (text) => getPluginHostSdk().kits.textTransforms.cleanTrackedUrl(text).changed,
    run(ctx) {
      const result = getPluginHostSdk().kits.textTransforms.cleanTrackedUrl(ctx.input.text)
      if (!result.ok) return ctx.output.error(ctx.t('cleanUrl.invalid'))
      return ctx.output.text(result.url)
    },
  },
  {
    id: 'json.typescript', title: 'typescript.title', icon: 'FileCode', textMatch: isJson,
    aliases: ['json to typescript', 'JSON 转 TypeScript'],
    run(ctx) {
      try { return ctx.output.text(inferJsonType(ctx.input.text), { language: 'typescript' }) }
      catch (error) { return ctx.output.error(ctx.t(error instanceof JsonTypeInferenceError ? `error.${error.code}` : 'error.typeInvalidJson')) }
    },
  },

] satisfies PluginToolContribution[]).map((tool): PluginToolContribution => ({
  inputPolicy: { mode: 'auto' }, policy: { effect: 'pure' },
  surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
  ...tool,
}))
