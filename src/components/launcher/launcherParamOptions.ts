import { localized } from '../../store'
import { t, type Locale } from '../../i18n'
import type { LauncherParamSpec } from '../../workspace/launcher/types'

export type ParamOption = {
  label: string
  labelI18n?: Partial<Record<Locale, string>>
  description?: string
  descriptionI18n?: Partial<Record<Locale, string>>
  value: unknown
}

export function paramOptions(param: LauncherParamSpec, locale: Locale): ParamOption[] {
  if (param.type === 'boolean') {
    return [
      { label: t(locale, 'palette.boolYes'), value: true },
      { label: t(locale, 'palette.boolNo'), value: false },
    ]
  }
  return (param.options ?? []).map((option) => {
    if (typeof option === 'string') return { label: option, value: option }
    return {
      label: localized(option.label, option.labelI18n, locale),
      labelI18n: option.labelI18n,
      description: localized(option.description ?? '', option.descriptionI18n, locale),
      descriptionI18n: option.descriptionI18n,
      value: option.value,
    }
  })
}

/** Resolve a committed param value back to a short display label. */
export function resolveParamValueLabel(param: LauncherParamSpec, value: unknown, locale: Locale): string {
  if (value === undefined || value === null) return '-'
  if (param.type === 'boolean') return value ? t(locale, 'palette.boolYes') : t(locale, 'palette.boolNo')
  if (param.type === 'multi-select' && Array.isArray(value)) {
    const labels = value.map((item) => resolveSingleParamValueLabel(param, item, locale))
    return labels.length > 2 ? `${labels.slice(0, 2).join(', ')} +${labels.length - 2}` : labels.join(', ')
  }
  return resolveSingleParamValueLabel(param, value, locale)
}

function resolveSingleParamValueLabel(param: LauncherParamSpec, value: unknown, locale: Locale): string {
  const options = paramOptions(param, locale)
  const match = options.find((option) => String(option.value) === String(value))
  if (match) return match.label
  const str = String(value)
  return str.length > 12 ? `${str.slice(0, 11)}…` : str
}
