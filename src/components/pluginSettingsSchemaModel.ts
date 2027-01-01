import type {
  PluginPermission,
  PluginPermissionSnapshot,
  PluginSettingsField,
  PluginSettingsObjectListField,
  PluginSettingsObjectListItemField,
  PluginSettingsSchema,
} from '../workspace/pluginTypes'
import { describePluginPermission } from '../workspace/pluginPermissions'
import { translate, type Locale } from '../i18n'

export function localize(
  text: string | undefined,
  textI18n: Partial<Record<Locale, string>> | undefined,
  locale: Locale,
  translateText?: (key: string) => string,
): string {
  return textI18n?.[locale] ?? (text ? translateText?.(text) ?? text : '')
}

export function getSettingsRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

export function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null, null, 2)
  } catch {
    return ''
  }
}

export function getObjectList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
}

export function makeListItem(defaults: Record<string, unknown> | undefined, existing: Record<string, unknown>[]): Record<string, unknown> {
  const item = { ...(defaults ?? {}) }
  if (typeof item.id === 'string') {
    const base = item.id.trim() || 'item'
    let index = existing.length + 1
    let id = `${base}-${index}`
    const used = new Set(existing.map((entry) => String(entry.id ?? '')))
    while (used.has(id)) {
      index += 1
      id = `${base}-${index}`
    }
    item.id = id
  }
  return item
}

export function permissionReason(permissions: PluginPermissionSnapshot | undefined, required: PluginPermission[] | undefined, locale: Locale): string {
  if (!permissions || !required?.length) return ''
  const missing = required.filter((permission) => !permissions[permission]?.granted)
  if (missing.length === 0) return ''
  const labels = missing.map((permission) => describePluginPermission(permission, locale)).join(' · ')
  return translate(locale, 'scripts', 'settingsPermissionRequired', { permissions: labels })
}

export function isRenderableField<TSettings>(field: PluginSettingsField<TSettings>): boolean {
  if (field.kind !== 'select') return true
  if (field.optionsFrom) return true
  return field.options.length > 1
}

export function isRenderableObjectListItemField(field: PluginSettingsObjectListItemField): boolean {
  return field.kind !== 'select' || (field.options?.length ?? 0) > 1
}

export function resolveSelectOptions(
  field: { options?: { value: string; label: string; labelI18n?: Partial<Record<Locale, string>> }[]; optionsFrom?: { listKey: string; valueKey?: string; labelKey?: string } },
  record: Record<string, unknown>,
): { value: string; label: string; labelI18n?: Partial<Record<Locale, string>> }[] {
  if (field.optionsFrom) {
    const list = getObjectList(record[field.optionsFrom.listKey])
    const valueKey = field.optionsFrom.valueKey ?? 'id'
    const labelKey = field.optionsFrom.labelKey ?? 'name'
    return list.map((item, index) => ({
      value: String(item[valueKey] ?? index),
      label: String(item[labelKey] ?? item[valueKey] ?? index),
    }))
  }
  return field.options ?? []
}

export function isItemFieldVisible(field: PluginSettingsObjectListItemField, item: Record<string, unknown>): boolean {
  if (!field.visibleWhen) return true
  return item[field.visibleWhen.key] === field.visibleWhen.equals
}

export function clampNumber(value: number, min?: number, max?: number): number {
  if (Number.isFinite(min) && value < Number(min)) return Number(min)
  if (Number.isFinite(max) && value > Number(max)) return Number(max)
  return value
}

export function isEmptySettingsValue(value: unknown): boolean {
  if (value == null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

export function validateSettingsFieldValue(
  field: {
    required?: boolean
    validate?: (value: unknown, ctx: never) => string | null | undefined
    kind?: string
    min?: number
    max?: number
  },
  raw: unknown,
  ctx: unknown,
  locale: Locale,
): string {
  if (field.required && isEmptySettingsValue(raw)) {
    return translate(locale, 'scripts', 'settingsFieldRequired')
  }
  if (field.kind === 'number' && typeof raw === 'number' && Number.isFinite(raw)) {
    if (Number.isFinite(field.min) && raw < Number(field.min)) {
      return translate(locale, 'scripts', 'settingsFieldOutOfRange', {
        min: String(field.min),
        max: String(field.max ?? field.min),
      })
    }
    if (Number.isFinite(field.max) && raw > Number(field.max)) {
      return translate(locale, 'scripts', 'settingsFieldOutOfRange', {
        min: String(field.min ?? field.max),
        max: String(field.max),
      })
    }
  }
  if (typeof field.validate === 'function') {
    try {
      const message = field.validate(raw, ctx as never)
      if (typeof message === 'string' && message.trim()) return message
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  return ''
}

/** Text of a list item field; shipped, unedited defaults follow the locale via localizedDefaults. */
export function resolveObjectListItemText(
  localizedDefaults: PluginSettingsObjectListField['localizedDefaults'],
  item: Record<string, unknown>,
  key: string,
  translateText?: (key: string) => string,
): string {
  const raw = String(item[key] ?? '')
  const spec = localizedDefaults?.[String(item.id ?? '')]?.[key]
  return spec && raw === spec.value && translateText ? translateText(spec.textKey) : raw
}

export function resolveObjectListItemSubtitle(
  field: { fields: PluginSettingsObjectListItemField[] },
  item: Record<string, unknown>,
  locale: Locale,
  translateText?: (key: string) => string,
): string {
  const aliases = Array.isArray(item.aliases) ? item.aliases.map(String).filter(Boolean) : []
  if (aliases.length > 0) return aliases.slice(0, 3).join(' · ')
  const providerRaw = typeof item.provider === 'string' ? item.provider : ''
  if (!providerRaw) return ''
  const providerField = field.fields.find((itemField) => itemField.kind === 'select' && itemField.key === 'provider')
  const option = providerField?.options?.find((candidate) => candidate.value === providerRaw)
  return option ? localize(option.label, option.labelI18n, locale, translateText) : providerRaw
}

export function groupObjectListItemFields(
  fields: PluginSettingsObjectListItemField[],
  item: Record<string, unknown>,
): Array<{ group: string | undefined; fields: PluginSettingsObjectListItemField[]; advanced: boolean }> {
  const visible = fields.filter(isRenderableObjectListItemField).filter((itemField) => isItemFieldVisible(itemField, item))
  const groups: Array<{ group: string | undefined; fields: PluginSettingsObjectListItemField[]; advanced: boolean }> = []
  for (const itemField of visible) {
    const group = itemField.group
    const advanced = Boolean(group && itemField.groupCollapsed)
    const last = groups[groups.length - 1]
    if (last && last.group === group) last.fields.push(itemField)
    else groups.push({ group, fields: [itemField], advanced })
  }
  return groups
}

export function partitionFullBleedSchema<TSettings>(
  schema: PluginSettingsSchema<TSettings>,
  includeToolbar: boolean,
): {
  toolbarEntries: Array<{ sectionId: string; field: PluginSettingsField<TSettings> }>
  listEntry?: { sectionId: string; field: PluginSettingsField<TSettings> }
} {
  const entries = schema.sections.flatMap((section) =>
    section.fields.filter(isRenderableField).map((field) => ({ sectionId: section.id, field })),
  )
  return {
    toolbarEntries: includeToolbar ? entries.filter(({ field }) => field.kind !== 'object-list') : [],
    listEntry: entries.find(({ field }) => field.kind === 'object-list'),
  }
}
