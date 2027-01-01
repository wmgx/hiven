/**
 * First-party Random plugin.
 *
 * Independent tools for common random generation: integer, float, string,
 * UUID, password, hex, color, boolean. Params use explicit defaults so
 * launcher can quick-run; users can still customize via param flow.
 */

import { definePlugin } from '@hiven/plugin'

import {
  asInt,
  asNumber,
  multi,
  parseCount,
  randomBoolean,
  randomColor,
  randomFloat,
  randomHex,
  randomInt,
  randomPassword,
  randomString,
  randomUuid,
  toolErrorMessage,
} from './generators'

export { randomBoolean, randomColor, randomFloat, randomHex, randomInt, randomPassword, randomString, randomUuid }

// ─── Plugin Definition ────────────────────────────────────────────────────────

export const randomPlugin = definePlugin({
  tools: [
    {
      id: 'random.integer',
      policy: { effect: 'pure' },
      title: 'integer.title',
      subtitle: 'integer.description',
      icon: 'Dices',
      aliases: ['random int', 'rand int', '随机整数', '随机数'],
      params: [
        { key: 'min', label: 'param.min', type: 'number', default: 0 },
        { key: 'max', label: 'param.max', type: 'number', default: 100 },
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const min = asInt(ctx.params.min, 0)
          const max = asInt(ctx.params.max, 100)
          if (max < min) return ctx.output.error(ctx.t('error.range'))
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => String(randomInt(min, max))))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
    {
      id: 'random.float',
      policy: { effect: 'pure' },
      title: 'float.title',
      subtitle: 'float.description',
      icon: 'Percent',
      aliases: ['random float', 'random decimal', '随机小数', '随机浮点'],
      params: [
        { key: 'min', label: 'param.min', type: 'number', default: 0 },
        { key: 'max', label: 'param.max', type: 'number', default: 1 },
        { key: 'decimals', label: 'param.decimals', type: 'number', default: 2 },
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const min = asNumber(ctx.params.min, 0)
          const max = asNumber(ctx.params.max, 1)
          if (max < min) return ctx.output.error(ctx.t('error.range'))
          const decimals = asInt(ctx.params.decimals, 2)
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => randomFloat(min, max, decimals)))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
    {
      id: 'random.string',
      policy: { effect: 'pure' },
      title: 'string.title',
      subtitle: 'string.description',
      icon: 'Type',
      aliases: ['random string', 'rand str', '随机字符串', '随机串'],
      params: [
        { key: 'length', label: 'param.length', type: 'number', default: 16 },
        {
          key: 'charset',
          label: 'param.charset',
          type: 'single-select',
          options: [
            { label: 'param.charset.alphanumeric', value: 'alphanumeric' },
            { label: 'param.charset.alpha', value: 'alpha' },
            { label: 'param.charset.numeric', value: 'numeric' },
            { label: 'param.charset.hex', value: 'hex' },
            { label: 'param.charset.base64url', value: 'base64url' },
            { label: 'param.charset.symbols', value: 'symbols' },
            { label: 'param.charset.lower', value: 'lower' },
            { label: 'param.charset.upper', value: 'upper' },
          ],
          default: 'alphanumeric',
        },
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const length = asInt(ctx.params.length, 16)
          if (length < 1 || length > 1024) return ctx.output.error(ctx.t('error.length'))
          const charset = String(ctx.params.charset ?? 'alphanumeric')
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => randomString(length, charset)))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
    {
      id: 'random.uuid',
      policy: { effect: 'pure' },
      title: 'uuid.title',
      subtitle: 'uuid.description',
      icon: 'Fingerprint',
      aliases: ['uuid', 'guid', 'uuidv4', '随机uuid', '生成uuid'],
      params: [
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => randomUuid()))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
    {
      id: 'random.password',
      policy: { effect: 'pure' },
      title: 'password.title',
      subtitle: 'password.description',
      icon: 'KeyRound',
      aliases: ['password', 'passwd', '随机密码', '生成密码'],
      params: [
        { key: 'length', label: 'param.length', type: 'number', default: 16 },
        {
          key: 'symbols',
          label: 'param.symbols',
          type: 'single-select',
          options: [
            { label: 'param.symbols.yes', value: 'yes' },
            { label: 'param.symbols.no', value: 'no' },
          ],
          default: 'yes',
        },
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const length = asInt(ctx.params.length, 16)
          if (length < 1 || length > 1024) return ctx.output.error(ctx.t('error.length'))
          const includeSymbols = ctx.params.symbols !== 'no'
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => randomPassword(length, includeSymbols)))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
    {
      id: 'random.hex',
      policy: { effect: 'pure' },
      title: 'hex.title',
      subtitle: 'hex.description',
      icon: 'Binary',
      aliases: ['random hex', 'random bytes', '随机hex', '随机字节'],
      params: [
        { key: 'bytes', label: 'param.bytes', type: 'number', default: 16 },
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const bytes = asInt(ctx.params.bytes, 16)
          if (bytes < 1 || bytes > 1024) return ctx.output.error(ctx.t('error.bytes'))
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => randomHex(bytes)))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
    {
      id: 'random.color',
      policy: { effect: 'pure' },
      title: 'color.title',
      subtitle: 'color.description',
      icon: 'Palette',
      aliases: ['random color', 'random hex color', '随机颜色', '随机色值'],
      params: [
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => randomColor()))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
    {
      id: 'random.boolean',
      policy: { effect: 'pure' },
      title: 'boolean.title',
      subtitle: 'boolean.description',
      icon: 'ToggleLeft',
      aliases: ['random bool', 'random true false', '随机布尔', '随机真假'],
      params: [
        { key: 'count', label: 'param.count', type: 'number', default: 1 },
      ],
      run(ctx) {
        try {
          const count = parseCount(ctx.params.count)
          return ctx.output.text(multi(count, () => randomBoolean()))
        } catch (e: unknown) {
          return ctx.output.error(toolErrorMessage(ctx.t, e))
        }
      },
      surfaces: { launcher: { surfaces: ['global-launcher', 'quick-editor-command'] }, panel: true },
    },
  ],
})

export default randomPlugin
