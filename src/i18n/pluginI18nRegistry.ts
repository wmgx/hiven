/**
 * Plugin i18n integration with the unified registry.
 *
 * This module bridges the plugin loading pipeline with the unified i18n registry.
 * It handles:
 *   1. Registering/unregistering plugin messages via the unified registry
 *   2. Load-time contribution localization (expanding keys into { text, textI18n })
 *
 * Public API for plugin loader:
 *   - registerPluginMessages(pluginId, messages)  — called during plugin load
 *   - unregisterPluginMessages(pluginId)          — called during plugin disable
 *   - localizeContributions(pluginId, contributions) — expand locale keys
 */

import { registerMessages, unregisterMessages, getMessages, translate, type Locale, type Messages } from './registry'
import type {
  PluginDefinition,
  PluginSettingsContribution,
  PluginSettingsField,
  PluginSettingsModalContribution,
  PluginSettingsObjectListItemField,
  PluginSettingsOption,
  PluginSettingsSchema,
  PluginSettingsSection,
  PluginUiContribution,
  PluginUiSurfaceContribution,
} from '../workspace/pluginTypes'
import type {
  LauncherInputSpec,
  LauncherItemContribution,
  LauncherItemDisplay,
  PanelActionContribution,
  PluginToolContribution,
} from '../workspace/launcher/types'

export type { Messages as PluginMessages } from './registry'

const SUPPORTED_LOCALES: Locale[] = ['en', 'zh']

/**
 * Register plugin messages into the unified registry.
 * The pluginId becomes the namespace.
 */
export function registerPluginMessages(pluginId: string, messages: Messages): void {
  registerMessages(pluginId, messages)
}

/**
 * Unregister plugin messages from the unified registry.
 */
export function unregisterPluginMessages(pluginId: string): void {
  unregisterMessages(pluginId)
}

export type PluginT = (key: string, vars?: Record<string, string | number>) => string

export function makePluginT(pluginId: string, locale: Locale): PluginT {
  return (key, vars) => translate(locale, pluginId, key, vars)
}

// ─── Contribution Localization (load-time) ─────────────────────────────────────

type I18nMap = Partial<Record<Locale, string>>

type LocalizableParam = {
  label: string
  labelI18n?: I18nMap
  hint?: string
  hintI18n?: I18nMap
  options?: Array<
    | string
    | {
        label: string
        value: string
        labelI18n?: I18nMap
        description?: string
        descriptionI18n?: I18nMap
      }
  >
}

/** Build a per-locale map for a key; returns null when no locale defines it. */
function localizeKey(messages: Messages, key: string): { text: string; i18n: I18nMap } | null {
  const i18n: I18nMap = {}
  let found = false
  for (const locale of SUPPORTED_LOCALES) {
    const value = messages[locale]?.[key]
    if (value != null) {
      i18n[locale] = value
      found = true
    }
  }
  if (!found) return null
  const text = i18n.en ?? SUPPORTED_LOCALES.map((l) => i18n[l]).find((v) => v != null) ?? key
  return { text, i18n }
}

function localizeParam<TParam extends LocalizableParam>(messages: Messages, param: TParam): TParam {
  const next: TParam = { ...param }
  const label = localizeKey(messages, param.label)
  if (label) {
    next.label = label.text
    next.labelI18n = { ...label.i18n, ...param.labelI18n }
  }
  if (param.hint) {
    const hint = localizeKey(messages, param.hint)
    if (hint) {
      next.hint = hint.text
      next.hintI18n = { ...hint.i18n, ...param.hintI18n }
    }
  }
  if (Array.isArray(param.options)) {
    next.options = param.options.map((option) => {
      if (typeof option === 'string') return option
      let nextOpt = { ...option }
      const optLabel = localizeKey(messages, option.label)
      if (optLabel) {
        nextOpt = {
          ...nextOpt,
          label: optLabel.text,
          labelI18n: { ...optLabel.i18n, ...option.labelI18n },
        }
      }
      if (option.description) {
        const optDesc = localizeKey(messages, option.description)
        if (optDesc) {
          nextOpt = {
            ...nextOpt,
            description: optDesc.text,
            descriptionI18n: { ...optDesc.i18n, ...option.descriptionI18n },
          }
        }
      }
      return nextOpt
    }) as TParam['options']
  }
  return next
}

function localizeDisplay(messages: Messages, display: LauncherItemDisplay): LauncherItemDisplay {
  const next: LauncherItemDisplay = { ...display }
  const title = localizeKey(messages, display.title)
  if (title) {
    next.title = title.text
    next.titleI18n = { ...title.i18n, ...display.titleI18n }
  }
  if (display.subtitle) {
    const subtitle = localizeKey(messages, display.subtitle)
    if (subtitle) {
      next.subtitle = subtitle.text
      next.subtitleI18n = { ...subtitle.i18n, ...display.subtitleI18n }
    }
  }
  return next
}

function localizeTool<TSettings>(messages: Messages, tool: PluginToolContribution<TSettings>): PluginToolContribution<TSettings> {
  const next: PluginToolContribution<TSettings> = { ...tool }
  const title = localizeKey(messages, tool.title)
  if (title) {
    next.title = title.text
    next.titleI18n = { ...title.i18n, ...tool.titleI18n }
  }
  if (tool.subtitle) {
    const subtitle = localizeKey(messages, tool.subtitle)
    if (subtitle) {
      next.subtitle = subtitle.text
      next.subtitleI18n = { ...subtitle.i18n, ...tool.subtitleI18n }
    }
  }
  if (tool.params) {
    next.params = tool.params.map((param) => localizeParam(messages, param))
  }
  return next
}

function localizeLauncherInputSpec(messages: Messages, input: LauncherInputSpec): LauncherInputSpec {
  const next: LauncherInputSpec = { ...input }
  if (input.placeholder) {
    const placeholder = localizeKey(messages, input.placeholder)
    if (placeholder) {
      next.placeholder = placeholder.text
      next.placeholderI18n = { ...placeholder.i18n, ...input.placeholderI18n }
    }
  }
  if (input.emptyInputMessage) {
    const message = localizeKey(messages, input.emptyInputMessage)
    if (message) {
      next.emptyInputMessage = message.text
      next.emptyInputMessageI18n = { ...message.i18n, ...input.emptyInputMessageI18n }
    }
  }
  return next
}

function localizeLauncherItem<TSettings>(
  messages: Messages,
  item: LauncherItemContribution<TSettings>,
): LauncherItemContribution<TSettings> {
  const next: LauncherItemContribution<TSettings> = {
    ...item,
    display: localizeDisplay(messages, item.display),
  }
  if (item.behavior?.type === 'collect-input') {
    next.behavior = {
      ...item.behavior,
      input: localizeLauncherInputSpec(messages, item.behavior.input),
    }
  }
  if (item.params) {
    next.params = item.params.map((param) => localizeParam(messages, param))
  }
  return next
}

function localizePanelAction<TSettings>(
  messages: Messages,
  action: PanelActionContribution<TSettings>,
): PanelActionContribution<TSettings> {
  const title = localizeKey(messages, action.title)
  if (!title) return action
  return { ...action, title: title.text, titleI18n: { ...title.i18n, ...action.titleI18n } }
}

function localizeSettingsOption(messages: Messages, option: PluginSettingsOption): PluginSettingsOption {
  const label = localizeKey(messages, option.label)
  if (!label) return option
  return { ...option, label: label.text, labelI18n: { ...label.i18n, ...option.labelI18n } }
}

function localizeObjectListItemField(
  messages: Messages,
  field: PluginSettingsObjectListItemField,
): PluginSettingsObjectListItemField {
  const next: PluginSettingsObjectListItemField = { ...field }
  const label = localizeKey(messages, field.label)
  if (label) {
    next.label = label.text
    next.labelI18n = { ...label.i18n, ...field.labelI18n }
  }
  if (field.description) {
    const description = localizeKey(messages, field.description)
    if (description) {
      next.description = description.text
      next.descriptionI18n = { ...description.i18n, ...field.descriptionI18n }
    }
  }
  if (field.placeholder) {
    const placeholder = localizeKey(messages, field.placeholder)
    if (placeholder) {
      next.placeholder = placeholder.text
      next.placeholderI18n = { ...placeholder.i18n, ...field.placeholderI18n }
    }
  }
  if (field.buttonLabel) {
    const buttonLabel = localizeKey(messages, field.buttonLabel)
    if (buttonLabel) {
      next.buttonLabel = buttonLabel.text
      next.buttonLabelI18n = { ...buttonLabel.i18n, ...field.buttonLabelI18n }
    }
  }
  if (field.group) {
    const group = localizeKey(messages, field.group)
    if (group) {
      next.group = group.text
      next.groupI18n = { ...group.i18n, ...field.groupI18n }
    }
  }
  if (field.unit) {
    const unit = localizeKey(messages, field.unit)
    if (unit) {
      next.unit = unit.text
      next.unitI18n = { ...unit.i18n, ...field.unitI18n }
    }
  }
  if (Array.isArray(field.options)) {
    next.options = field.options.map((option) => localizeSettingsOption(messages, option))
  }
  return next
}

function localizeSettingsField<TSettings>(
  messages: Messages,
  field: PluginSettingsField<TSettings>,
): PluginSettingsField<TSettings> {
  const next = { ...field } as PluginSettingsField<TSettings> & Record<string, unknown>
  const label = localizeKey(messages, field.label)
  if (label) {
    next.label = label.text
    next.labelI18n = { ...label.i18n, ...field.labelI18n }
  }
  if (field.description) {
    const description = localizeKey(messages, field.description)
    if (description) {
      next.description = description.text
      next.descriptionI18n = { ...description.i18n, ...field.descriptionI18n }
    }
  }
  if ('placeholder' in field && typeof field.placeholder === 'string') {
    const placeholder = localizeKey(messages, field.placeholder)
    if (placeholder) {
      next.placeholder = placeholder.text
      next.placeholderI18n = { ...placeholder.i18n, ...field.placeholderI18n }
    }
  }
  if ('unit' in field && typeof field.unit === 'string') {
    const unit = localizeKey(messages, field.unit)
    if (unit) {
      next.unit = unit.text
      next.unitI18n = { ...unit.i18n, ...field.unitI18n }
    }
  }
  if ('buttonLabel' in field && typeof field.buttonLabel === 'string') {
    const buttonLabel = localizeKey(messages, field.buttonLabel)
    if (buttonLabel) {
      next.buttonLabel = buttonLabel.text
      next.buttonLabelI18n = { ...buttonLabel.i18n, ...field.buttonLabelI18n }
    }
  }
  if ('options' in field && Array.isArray(field.options)) {
    next.options = field.options.map((option) => localizeSettingsOption(messages, option))
  }
  if (field.kind === 'object-list') {
    if (field.itemLabel) {
      const itemLabel = localizeKey(messages, field.itemLabel)
      if (itemLabel) {
        next.itemLabel = itemLabel.text
        next.itemLabelI18n = { ...itemLabel.i18n, ...field.itemLabelI18n }
      }
    }
    if (field.addLabel) {
      const addLabel = localizeKey(messages, field.addLabel)
      if (addLabel) {
        next.addLabel = addLabel.text
        next.addLabelI18n = { ...addLabel.i18n, ...field.addLabelI18n }
      }
    }
    if (field.emptyText) {
      const emptyText = localizeKey(messages, field.emptyText)
      if (emptyText) {
        next.emptyText = emptyText.text
        next.emptyTextI18n = { ...emptyText.i18n, ...field.emptyTextI18n }
      }
    }
    if (Array.isArray(field.fields)) {
      next.fields = field.fields.map((subField) => localizeObjectListItemField(messages, subField))
    }
  }
  return next as PluginSettingsField<TSettings>
}

function localizeSettingsSection<TSettings>(
  messages: Messages,
  section: PluginSettingsSection<TSettings>,
): PluginSettingsSection<TSettings> {
  const next: PluginSettingsSection<TSettings> = {
    ...section,
    fields: section.fields.map((field) => localizeSettingsField(messages, field)),
  }
  if (section.title) {
    const title = localizeKey(messages, section.title)
    if (title) {
      next.title = title.text
      next.titleI18n = { ...title.i18n, ...section.titleI18n }
    }
  }
  if (section.description) {
    const description = localizeKey(messages, section.description)
    if (description) {
      next.description = description.text
      next.descriptionI18n = { ...description.i18n, ...section.descriptionI18n }
    }
  }
  return next
}

function localizeSettingsSchema<TSettings>(
  messages: Messages,
  schema: PluginSettingsSchema<TSettings>,
): PluginSettingsSchema<TSettings> {
  return {
    ...schema,
    sections: schema.sections.map((section) => localizeSettingsSection(messages, section)),
  }
}

function localizeSettingsModal<TSettings>(
  messages: Messages,
  modal: PluginSettingsModalContribution<TSettings>,
): PluginSettingsModalContribution<TSettings> {
  const title = localizeKey(messages, modal.title)
  if (!title) return modal
  return { ...modal, title: title.text, titleI18n: { ...title.i18n, ...modal.titleI18n } }
}

function localizeSettings<TSettings>(
  messages: Messages,
  settings: PluginSettingsContribution<TSettings> | undefined,
): PluginSettingsContribution<TSettings> | undefined {
  if (!settings) return settings
  const next: PluginSettingsContribution<TSettings> = { ...settings }
  if (settings.title) {
    const title = localizeKey(messages, settings.title)
    if (title) {
      next.title = title.text
      next.titleI18n = { ...title.i18n, ...settings.titleI18n }
    }
  }
  if (settings.schema) {
    next.schema = localizeSettingsSchema(messages, settings.schema)
  }
  if (settings.modals) {
    next.modals = settings.modals.map((modal) => localizeSettingsModal(messages, modal))
  }
  return next
}

function localizeSurface<TSettings>(
  messages: Messages,
  surface: PluginUiSurfaceContribution<TSettings>,
): PluginUiSurfaceContribution<TSettings> {
  const title = localizeKey(messages, surface.title)
  if (!title) return surface
  return { ...surface, title: title.text, titleI18n: { ...title.i18n, ...surface.titleI18n } }
}

function localizeUi<TSettings>(
  messages: Messages,
  ui: PluginUiContribution<TSettings> | undefined,
): PluginUiContribution<TSettings> | undefined {
  if (!ui) return ui
  return {
    ...ui,
    surfaces: ui.surfaces?.map((surface) => localizeSurface(messages, surface)),
  }
}

export type LocalizedContributions<TSettings = unknown> = {
  tools: PluginToolContribution<TSettings>[]
  launcher?: PluginDefinition<TSettings>['launcher']
  panel?: PluginDefinition<TSettings>['panel']
  ui?: PluginUiContribution<TSettings>
  settings?: PluginSettingsContribution<TSettings>
  definition: PluginDefinition<TSettings>
}

/**
 * Expand locale keys in a plugin's contributions into the `{ text, textI18n }`
 * protocol using the plugin's registered messages.
 */
export function localizeContributions(
  pluginId: string,
  contributions: PluginDefinition,
): LocalizedContributions {
  const messages = getMessages(pluginId) ?? {}
  const tools = (contributions.tools ?? []).map((tool) => localizeTool(messages, tool))
  const toolsById = new Map(tools.map((tool) => [tool.id, tool]))
  // Wrap toolsFor so launcher collect gets localized titles even when the
  // plugin closure returns the raw (pre-localize) tool objects by id.
  const toolsFor = contributions.toolsFor
    ? (settings: unknown) => {
        try {
          const selected = contributions.toolsFor!(settings as never)
          if (!Array.isArray(selected)) return tools
          return selected.map((tool) => {
            const existing = toolsById.get(tool.id)
            if (existing) return existing
            return localizeTool(messages, tool)
          })
        } catch (error) {
          console.warn(`[plugin-i18n] toolsFor failed for "${pluginId}":`, error)
          return tools
        }
      }
    : undefined
  const launcherItems = contributions.launcher?.items?.map((item) => localizeLauncherItem(messages, item))
  const launcherItemsFor = contributions.launcher?.itemsFor
  const itemsFor = launcherItemsFor
    ? (settings: unknown) => {
        const selected = launcherItemsFor(settings)
        // Localize the current contribution, never an older item with the same id.
        return Array.isArray(selected)
          ? selected.map((item) => localizeLauncherItem(messages, item))
          : selected
      }
    : undefined
  const panelActions = contributions.panel?.actions?.map((action) => localizePanelAction(messages, action))
  const launcher = contributions.launcher
    ? { ...contributions.launcher, items: launcherItems, itemsFor }
    : undefined
  const panel = contributions.panel
    ? { ...contributions.panel, actions: panelActions }
    : undefined
  const ui = localizeUi(messages, contributions.ui)
  const settings = localizeSettings(messages, contributions.settings)
  const definition: PluginDefinition = {
    ...contributions,
    tools,
    toolsFor,
    launcher,
    panel,
    ui,
    settings,
  }

  return {
    tools,
    launcher,
    panel,
    ui,
    settings,
    definition,
  }
}
