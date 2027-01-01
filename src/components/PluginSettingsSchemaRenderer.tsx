import './PluginSettingsSchemaRenderer.css'
import { ChevronRight, Eye, EyeOff, Plus, Trash2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import type {
  PluginSettingsActionField,
  PluginSettingsActionProgress,
  PluginSettingsField,
  PluginSettingsModalField,
  PluginSettingsObjectListField,
  PluginSettingsObjectListItemField,
  PluginSettingsSchema,
  PluginPermissionSnapshot,
} from '../workspace/pluginTypes'
import { translate, type Locale } from '../i18n'
import { NumberField } from '../ui/NumberField'
import { ValueChip } from '../ui/ValueChip'
import { Switch } from '../ui/controls'
import { SurfaceStatus } from '../ui/SurfaceHeaderActions'
import { useImeKeyboard } from '../ui/useImeKeyboard'
import {
  clampNumber,
  getObjectList,
  getSettingsRecord,
  groupObjectListItemFields,
  isRenderableField,
  localize,
  makeListItem,
  partitionFullBleedSchema,
  permissionReason,
  resolveObjectListItemSubtitle,
  resolveObjectListItemText,
  resolveSelectOptions,
  stringifyJson,
  validateSettingsFieldValue,
} from './pluginSettingsSchemaModel'

type PluginSettingsSchemaRendererProps<TSettings = unknown> = {
  schema: PluginSettingsSchema<TSettings>
  locale: Locale
  translateText?: (key: string) => string
  value: TSettings
  updateValue: (patch: Partial<TSettings>) => void
  layout?: 'default' | 'inline-list' | 'list-subpage'
  onOpenList?: (key: string, label: string) => void
  onOpenModal: (field: PluginSettingsModalField<TSettings>) => void
  onRunAction: (field: PluginSettingsActionField<TSettings>, reportProgress: (progress: PluginSettingsActionProgress) => void) => Promise<void>
  permissions?: PluginPermissionSnapshot
}

export function PluginSettingsSchemaRenderer<TSettings = unknown>({
  schema,
  locale,
  translateText,
  value,
  updateValue,
  layout = 'default',
  onOpenModal,
  onOpenList,
  onRunAction,
  permissions,
}: PluginSettingsSchemaRendererProps<TSettings>) {
  const aliasIme = useImeKeyboard()
  const localizeText = (text: string | undefined, textI18n?: Partial<Record<Locale, string>>) =>
    localize(text, textI18n, locale, translateText)
  const record = getSettingsRecord(value)
  const [openObjectListCards, setOpenObjectListCards] = useState<Record<string, string>>({})
  const [undo, setUndo] = useState<{ key: string; item: Record<string, unknown>; index: number } | null>(null)
  const latestRecord = useRef(record)
  useLayoutEffect(() => { latestRecord.current = record }, [record])
  useEffect(() => {
    if (!undo) return
    const timer = window.setTimeout(() => setUndo(null), 5000)
    return () => window.clearTimeout(timer)
  }, [undo])
  const [numberDrafts, setNumberDrafts] = useState<Record<string, string>>({})
  const [listErrors, setListErrors] = useState<Record<string, string>>({})
  const [visibleSensitiveKeys, setVisibleSensitiveKeys] = useState<Set<string>>(new Set())
  const [touchedKeys, setTouchedKeys] = useState<Set<string>>(() => new Set())
  const [runningAction, setRunningAction] = useState<string | null>(null)
  const [actionProgress, setActionProgress] = useState<(PluginSettingsActionProgress & { id: string }) | null>(null)

  const setFieldValue = (key: string, next: unknown) => updateValue({ [key]: next } as Partial<TSettings>)
  const markTouched = (key: string) => setTouchedKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)))
  const renderFieldError = (message: string) => (message ? <div className="schema-field-error" role="alert">{message}</div> : null)

  function renderFieldTitle(label: string, description: string, reason = '') {
    return (
      <div className="schema-row-main">
        <div className="schema-row-name">{label}</div>
        {(reason || description) && (
          <div className={`schema-row-desc ${reason ? 'schema-row-desc-reason' : ''}`}>{reason || description}</div>
        )}
      </div>
    )
  }

  function renderControlLabel(label: string, description: string) {
    return (
      <>
        <span>{label}</span>
        {description && <small>{description}</small>}
      </>
    )
  }

  function renderSelectControl(
    label: string,
    currentValue: string,
    options: { value: string; label: string; labelI18n?: Partial<Record<Locale, string>> }[],
    onChange: (next: string) => void,
    disabled?: boolean,
  ) {
    return (
      <ValueChip
        label={label}
        hideLabel
        value={currentValue}
        disabled={disabled}
        options={options.map((option) => ({ value: option.value, label: localizeText(option.label, option.labelI18n) }))}
        onChange={(next) => onChange(String(next))}
      />
    )
  }

  function renderObjectListItemField(
    itemField: PluginSettingsObjectListItemField,
    item: Record<string, unknown>,
    controlId: string,
    onChange: (next: unknown) => void,
    localizedDefaults?: PluginSettingsObjectListField['localizedDefaults'],
  ) {
    const label = localizeText(itemField.label, itemField.labelI18n)
    const description = localizeText(itemField.description, itemField.descriptionI18n)
    const placeholder = localizeText(itemField.placeholder, itemField.placeholderI18n)
    const fieldValue = item[itemField.key]
    const itemLabel = renderControlLabel(label, description)
    const monoClass = itemField.mono || itemField.key.toLowerCase().includes('url') ? 'schema-mono' : ''

    function commitAliasInput(event: KeyboardEvent<HTMLInputElement>) {
      if (aliasIme.shouldIgnoreKeyDown(event)) return
      const input = event.currentTarget
      if (event.key === 'Backspace' && input.value === '') {
        const current = Array.isArray(fieldValue) ? fieldValue.map(String) : []
        if (current.length > 0) {
          event.preventDefault()
          onChange(current.slice(0, -1))
        }
        return
      }
      if (event.key !== 'Enter') return
      event.preventDefault()
      const nextAlias = input.value.trim()
      if (!nextAlias) return
      const current = Array.isArray(fieldValue) ? fieldValue.map(String) : []
      if (!current.includes(nextAlias)) onChange([...current, nextAlias])
      input.value = ''
    }

    if (itemField.kind === 'switch') {
      return (
        <div className="schema-inspector-row schema-object-list-switch">
          <div className="schema-inspector-label">{itemLabel}</div>
          <div className="schema-inspector-control schema-inspector-control--end">
            <Switch checked={Boolean(fieldValue)} onCheckedChange={onChange} aria-label={label} />
          </div>
        </div>
      )
    }

    if (itemField.kind === 'modal') {
      const reason = permissionReason(permissions, itemField.requires, locale)
      return (
        <div className="schema-inspector-row">
          <div className="schema-inspector-label">
            <span>{label}</span>
            {(reason || description) && <small className={reason ? 'schema-row-desc-reason' : undefined}>{reason || description}</small>}
          </div>
          <div className="schema-inspector-control schema-inspector-control--end">
            <button
              type="button"
              className="schema-inspector-link-btn"
              disabled={Boolean(reason)}
              onClick={() => onOpenModal({ kind: 'modal', id: itemField.key, modalId: itemField.modalId, label: itemField.label, context: { itemId: String(item.id ?? '') } })}
            >
              <span>{localizeText(itemField.buttonLabel, itemField.buttonLabelI18n)}</span>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      )
    }

    if (itemField.kind === 'select') {
      return (
        <div className="schema-inspector-row schema-object-list-field-select">
          <div className="schema-inspector-label">{itemLabel}</div>
          <div className="schema-inspector-control schema-inspector-control--end">
            {renderSelectControl(label, String(fieldValue ?? ''), itemField.options ?? [], onChange)}
          </div>
        </div>
      )
    }

    if (itemField.kind === 'number') {
      const unitLabel = localizeText(itemField.unit, itemField.unitI18n)
      const numeric = typeof fieldValue === 'number' ? fieldValue : Number(fieldValue)
      return (
        <label className="schema-inspector-row">
          <div className="schema-inspector-label">{itemLabel}</div>
          <div className="schema-inspector-control schema-inspector-control--end">
            <span className="plugin-settings-num-field-row">
              <NumberField
                value={Number.isFinite(numeric) ? numeric : 0}
                min={itemField.min}
                max={itemField.max}
                aria-label={label}
                onChange={(next) => onChange(clampNumber(next, itemField.min, itemField.max))}
              />
              {unitLabel && <span className="plugin-settings-num-unit">{unitLabel}</span>}
            </span>
          </div>
        </label>
      )
    }

    if (itemField.kind === 'string-list') {
      const aliases = Array.isArray(fieldValue) ? fieldValue.map(String) : []
      return (
        <label className="schema-inspector-row schema-inspector-row--top">
          <div className="schema-inspector-label">{itemLabel}</div>
          <div className="schema-inspector-control">
            <div className="schema-alias-box">
              {aliases.map((alias) => (
                <span className="schema-alias-chip" key={alias}>
                  {alias}
                  <button type="button" onClick={() => onChange(aliases.filter((candidate) => candidate !== alias))} aria-label={`${label}: ${alias}`}>×</button>
                </span>
              ))}
              <input
                type="text"
                placeholder={placeholder}
                onKeyDown={commitAliasInput}
                onCompositionStart={aliasIme.onCompositionStart}
                onCompositionEnd={aliasIme.onCompositionEnd}
                onBlur={aliasIme.onBlur}
              />
            </div>
          </div>
        </label>
      )
    }

    if (itemField.kind === 'textarea') {
      return (
        <label className="schema-inspector-stack">
          <div className="schema-inspector-label">{itemLabel}</div>
          <textarea
            className={`schema-inspector-input schema-inspector-textarea ${monoClass}`}
            rows={itemField.rows ?? 4}
            value={String(fieldValue ?? '')}
            placeholder={placeholder}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
        </label>
      )
    }

    if (itemField.sensitive) {
      const isVisible = visibleSensitiveKeys.has(controlId)
      return (
        <label className="schema-inspector-row schema-inspector-row--input">
          <div className="schema-inspector-label">{itemLabel}</div>
          <div className="schema-inspector-control">
            <span className="wr-sensitive-wrap">
              <input
                className={`schema-inspector-input ${monoClass}`}
                type={isVisible ? 'text' : 'password'}
                value={String(fieldValue ?? '')}
                placeholder={placeholder}
                onChange={(event) => onChange(event.currentTarget.value)}
              />
              <button
                type="button"
                className="wr-sensitive-toggle"
                aria-label={isVisible ? translate(locale, 'scripts', 'settingsSensitiveHide') : translate(locale, 'scripts', 'settingsSensitiveShow')}
                onClick={() => setVisibleSensitiveKeys((prev) => {
                  const next = new Set(prev)
                  if (next.has(controlId)) next.delete(controlId)
                  else next.add(controlId)
                  return next
                })}
              >
                {isVisible ? <EyeOff size={14} strokeWidth={2} /> : <Eye size={14} strokeWidth={2} />}
              </button>
            </span>
          </div>
        </label>
      )
    }

    return (
      <label className="schema-inspector-row schema-inspector-row--input">
        <div className="schema-inspector-label">{itemLabel}</div>
        <div className="schema-inspector-control">
          <input
            className={`schema-inspector-input ${monoClass}`}
            type="text"
            value={resolveObjectListItemText(localizedDefaults, item, itemField.key, translateText)}
            placeholder={placeholder}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
        </div>
      </label>
    )
  }

  function renderField(field: PluginSettingsField<TSettings>) {
    const label = localizeText(field.label, field.labelI18n)
    const description = localizeText(field.description, field.descriptionI18n)
    const reason = permissionReason(permissions, field.requires, locale)
    const disabled = Boolean(field.disabled || reason)
    const commonLabel = renderFieldTitle(label, description, reason)

    if (field.kind === 'action') {
      const progress = actionProgress?.id === field.id ? actionProgress : null
      return (
        <div className={`schema-row ${disabled ? 'is-disabled' : ''}`}>
          {commonLabel}
          <div className="schema-action-control">
            <button
              type="button"
              className="schema-button"
              disabled={disabled || runningAction === field.id}
              onClick={() => {
                setRunningAction(field.id)
                setActionProgress({ id: field.id, current: 0, label: '' })
                void onRunAction(field, (next) => setActionProgress({ id: field.id, ...next }))
                  .finally(() => { setRunningAction(null); setActionProgress(null) })
              }}
            >
              {localizeText(field.buttonLabel, field.buttonLabelI18n)}
            </button>
            {progress && (
              <div className="schema-action-progress">
                <div className="schema-action-progress-track" role="progressbar" aria-valuenow={progress.current} aria-valuemin={0} aria-valuemax={progress.total}>
                  <span style={{ transform: `scaleX(${progress.total ? Math.min(1, progress.current / progress.total) : 0.18})` }} />
                </div>
                {progress.label && <small>{progress.label}</small>}
              </div>
            )}
          </div>
        </div>
      )
    }

    if (field.kind === 'switch') {
      return (
        <div className={`schema-row ${disabled ? 'is-disabled' : ''}`}>
          {commonLabel}
          <span className="schema-row-control">
            <Switch checked={Boolean(record[field.key])} disabled={disabled} aria-label={label} onCheckedChange={(next) => setFieldValue(field.key, next)} />
          </span>
        </div>
      )
    }

    if (field.kind === 'number') {
      const scale = field.storageScale && field.storageScale > 0 ? field.storageScale : 1
      const rawValue = typeof record[field.key] === 'number' ? Number(record[field.key]) : 0
      const displayValue = scale === 1 ? rawValue : Number((rawValue / scale).toFixed(6))
      const unitLabel = localizeText(field.unit, field.unitI18n)
      const commitDisplayValue = (nextDisplayValue: number) => {
        const clamped = clampNumber(nextDisplayValue, field.min, field.max)
        setFieldValue(field.key, scale === 1 ? clamped : Math.round(clamped * scale))
      }
      const errorMessage = touchedKeys.has(field.key)
        ? validateSettingsFieldValue({ ...field, kind: 'number' }, scale === 1 ? rawValue : displayValue, value, locale)
        : ''
      return (
        <label className={`schema-row ${disabled ? 'is-disabled' : ''} ${errorMessage ? 'has-error' : ''}`}>
          {commonLabel}
          <div className="schema-row-control schema-row-control-number">
            <span className="plugin-settings-num-field">
              <NumberField value={Number.isFinite(displayValue) ? displayValue : 0} min={field.min} max={field.max} step={field.step} disabled={disabled} aria-label={label} aria-invalid={Boolean(errorMessage)} onChange={commitDisplayValue} onBlur={() => markTouched(field.key)} />
            </span>
            {unitLabel && <span className="plugin-settings-num-unit">{unitLabel}</span>}
            {renderFieldError(errorMessage)}
          </div>
        </label>
      )
    }

    if (field.kind === 'select') {
      const options = resolveSelectOptions(field, record)
      return (
        <div className={`schema-row ${disabled ? 'is-disabled' : ''}`}>
          {commonLabel}
          <div className="schema-row-control">
            {renderSelectControl(label, String(record[field.key] ?? ''), options, (next) => setFieldValue(field.key, next), disabled)}
          </div>
        </div>
      )
    }

    if (field.kind === 'text') {
      const errorMessage = touchedKeys.has(field.key) ? validateSettingsFieldValue(field, record[field.key], value, locale) : ''
      return (
        <label className={`schema-field-block ${disabled ? 'is-disabled' : ''} ${errorMessage ? 'has-error' : ''}`}>
          {commonLabel}
          <input
            className={field.mono ? 'schema-mono' : undefined}
            type="text"
            value={String(record[field.key] ?? '')}
            placeholder={localizeText(field.placeholder, field.placeholderI18n)}
            disabled={disabled}
            aria-invalid={Boolean(errorMessage)}
            onChange={(event: ChangeEvent<HTMLInputElement>) => setFieldValue(field.key, event.currentTarget.value)}
            onBlur={() => markTouched(field.key)}
          />
          {renderFieldError(errorMessage)}
        </label>
      )
    }

    if (field.kind === 'textarea') {
      const errorMessage = touchedKeys.has(field.key) ? validateSettingsFieldValue(field, record[field.key], value, locale) : ''
      return (
        <label className={`schema-field-block ${disabled ? 'is-disabled' : ''} ${errorMessage ? 'has-error' : ''}`}>
          {commonLabel}
          <textarea
            className={field.mono ? 'schema-mono' : undefined}
            rows={field.rows ?? 4}
            value={String(record[field.key] ?? '')}
            placeholder={localizeText(field.placeholder, field.placeholderI18n)}
            disabled={disabled}
            aria-invalid={Boolean(errorMessage)}
            onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setFieldValue(field.key, event.currentTarget.value)}
            onBlur={() => markTouched(field.key)}
          />
          {renderFieldError(errorMessage)}
        </label>
      )
    }

    if (field.kind === 'list') {
      const errorMessage = listErrors[field.key] ?? ''
      return (
        <label className={`schema-field-block ${disabled ? 'is-disabled' : ''} ${errorMessage ? 'has-error' : ''}`}>
          {commonLabel}
          <textarea
            className="schema-mono"
            rows={8}
            defaultValue={stringifyJson(record[field.key])}
            disabled={disabled}
            aria-invalid={Boolean(errorMessage)}
            onChange={() => {
              if (!listErrors[field.key]) return
              setListErrors((prev) => { const next = { ...prev }; delete next[field.key]; return next })
            }}
            onBlur={(event: ChangeEvent<HTMLTextAreaElement>) => {
              // Merely navigating to and away from this field must not save.
              if (event.currentTarget.value === stringifyJson(record[field.key])) return
              try {
                setFieldValue(field.key, JSON.parse(event.currentTarget.value))
                setListErrors((prev) => { if (!prev[field.key]) return prev; const next = { ...prev }; delete next[field.key]; return next })
              } catch {
                event.currentTarget.value = stringifyJson(record[field.key])
                setListErrors((prev) => ({ ...prev, [field.key]: translate(locale, 'scripts', 'settingsJsonInvalid') }))
              }
            }}
          />
          {renderFieldError(errorMessage)}
        </label>
      )
    }

    if (field.kind === 'object-list') {
      const items = getObjectList(record[field.key])
      const itemLabel = localizeText(field.itemLabel, field.itemLabelI18n) || label
      const addLabel = localizeText(field.addLabel, field.addLabelI18n) || '+'
      const selectedCardId = openObjectListCards[field.key]
      const selectedIndex = items.findIndex((item, i) => String(item.id ?? i) === selectedCardId)
      const activeIndex = selectedIndex >= 0 ? selectedIndex : (items.length > 0 ? 0 : -1)
      const activeItem = activeIndex >= 0 ? items[activeIndex] : null
      const activeCardId = activeItem ? String(activeItem.id ?? activeIndex) : ''

      const addItem = () => {
        const nextItem = makeListItem(field.itemDefaults, items)
        setFieldValue(field.key, [...items, nextItem])
        setOpenObjectListCards((current) => ({ ...current, [field.key]: String(nextItem.id ?? items.length) }))
      }

      const titleKey = field.itemTitleKey ?? 'title'
      const tagsKey = field.itemTagsKey
      const emptyText = localizeText(field.emptyText, field.emptyTextI18n) || translate(locale, 'scripts', 'settingsEmptyList')
      const emptyHint = translate(locale, 'scripts', 'settingsEmptyListHint')
      const deleteLabel = translate(locale, 'scripts', 'settingsDelete')
      const previewSpec = field.preview
      const previewTemplate = previewSpec && activeItem ? String(activeItem[previewSpec.templateKey] ?? '') : ''
      const previewSampleKey = `${field.key}:preview-sample`
      const previewSample = numberDrafts[previewSampleKey] ?? 'sample'
      const previewEncode = previewSpec?.encodeFlagKey ? activeItem?.[previewSpec.encodeFlagKey] !== false : false
      const previewUrl = previewSpec && previewTemplate
        ? previewTemplate.replaceAll(previewSpec.placeholder, previewEncode ? encodeURIComponent(previewSample) : previewSample)
        : ''
      const removeItem = () => {
        if (disabled || !activeItem) return
        setUndo({ key: field.key, item: activeItem, index: activeIndex })
        setFieldValue(field.key, items.filter((_, index) => index !== activeIndex))
      }

      if (onOpenList) {
        return (
          <div className={`schema-row ${disabled ? 'is-disabled' : ''}`}>
            {commonLabel}
            <button type="button" className="schema-row-control schema-list-entry-btn" aria-label={`${label} (${items.length})`} disabled={disabled} onClick={() => onOpenList(field.key, label)}>
              <span className="schema-list-entry-count">{items.length}</span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </div>
        )
      }

      const fullBleed = layout === 'inline-list' || layout === 'list-subpage'
      return (
        <div
          className={`schema-object-list ${fullBleed ? 'schema-object-list--full' : ''} ${disabled ? 'is-disabled' : ''}`}
          onKeyDown={(event) => {
            if (event.repeat || event.nativeEvent.isComposing) return
            if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]')) return
            if ((event.metaKey || event.ctrlKey) && event.key === 'Backspace') { event.preventDefault(); event.stopPropagation(); removeItem() }
          }}
        >
          {!fullBleed && <div className="schema-object-list-head">{commonLabel}</div>}
          <div className="schema-object-list-master-detail">
            {items.length > 0 && (
              <div className="schema-object-list-master">
                <div className="schema-object-list-master-items">
                  {items.map((item, itemIndex) => {
                    const cardId = String(item.id ?? itemIndex)
                    const title = resolveObjectListItemText(field.localizedDefaults, item, titleKey, translateText) || `${itemLabel} ${itemIndex + 1}`
                    const subtitle = resolveObjectListItemSubtitle(field, item, locale, translateText)
                    const tags = tagsKey && Array.isArray(item[tagsKey]) ? (item[tagsKey] as unknown[]).map(String).filter(Boolean) : []
                    return (
                      <button
                        key={`${cardId}-${itemIndex}`}
                        type="button"
                        className={`schema-object-list-master-item ${itemIndex === activeIndex ? 'is-active' : ''}`}
                        onClick={() => setOpenObjectListCards((current) => ({ ...current, [field.key]: cardId }))}
                      >
                        <span className="schema-object-list-master-item-top">
                          <span className={`schema-object-list-master-dot ${item.enabled !== false ? 'is-on' : ''}`} />
                          <span className="schema-object-list-master-title">{title}</span>
                          {tags.map((tag) => (
                            <span key={tag} className="schema-object-list-master-tag">{localizeText(tag, field.itemTagLabelsI18n?.[tag])}</span>
                          ))}
                        </span>
                        {subtitle && <span className="schema-object-list-master-sub">{subtitle}</span>}
                      </button>
                    )
                  })}
                </div>
                <div className="schema-object-list-master-footer">
                  <button type="button" className="schema-object-list-add" disabled={disabled} onClick={addItem}>
                    <Plus size={13} aria-hidden="true" />
                    <span>{addLabel}</span>
                  </button>
                </div>
              </div>
            )}
            <div className="schema-object-list-detail">
              {activeItem ? (
                <>
                  <div className="schema-object-list-detail-head">
                    <span className="schema-object-list-detail-title">
                      {resolveObjectListItemText(field.localizedDefaults, activeItem, titleKey, translateText) || `${itemLabel} ${activeIndex + 1}`}
                    </span>
                    <button type="button" className="schema-object-list-delete" disabled={disabled} onClick={removeItem}>
                      <Trash2 size={12} aria-hidden="true" />
                      <span>{deleteLabel}</span>
                    </button>
                  </div>
                  <div className="schema-object-list-grid">
                    {groupObjectListItemFields(field.fields, activeItem).map((grp, gi) => {
                      const groupTitle = grp.group ? localizeText(grp.group, grp.fields[0]?.groupI18n) : ''
                      const body = grp.fields.map((itemField) => (
                        <div key={itemField.key} className="schema-inspector-item">
                          {renderObjectListItemField(itemField, activeItem, `${field.key}:${activeCardId}:${itemField.key}`, (next) => {
                            setFieldValue(field.key, items.map((candidate, index) => (index === activeIndex ? { ...candidate, [itemField.key]: next } : candidate)))
                          }, field.localizedDefaults)}
                        </div>
                      ))
                      if (grp.advanced) {
                        return (
                          <details key={gi} className="schema-object-list-advanced">
                            <summary className="schema-object-list-advanced-summary">
                              <ChevronRight size={13} className="schema-object-list-advanced-chevron" aria-hidden="true" />
                              <span>{groupTitle}</span>
                            </summary>
                            <div className="schema-object-list-advanced-body">{body}</div>
                          </details>
                        )
                      }
                      return (
                        <div key={gi} className="schema-object-list-group">
                          {groupTitle && <div className="schema-object-list-group-title">{groupTitle}</div>}
                          <div className="schema-object-list-group-rows">{body}</div>
                        </div>
                      )
                    })}
                    {previewSpec && previewTemplate.includes(previewSpec.placeholder) && (
                      <div className="schema-object-list-preview">
                        <div className="schema-object-list-preview-row">
                          <span>{translate(locale, 'scripts', 'settingsPreview')}</span>
                          <span className="schema-object-list-preview-sample-wrap">
                            <span className="schema-object-list-preview-sample-label">{translate(locale, 'scripts', 'settingsPreviewSample')}</span>
                            <input
                              className="schema-object-list-preview-sample"
                              type="text"
                              value={previewSample}
                              onChange={(event) => setNumberDrafts((current) => ({ ...current, [previewSampleKey]: event.currentTarget.value }))}
                            />
                          </span>
                        </div>
                        <div className="schema-object-list-preview-url">{previewUrl}</div>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="schema-object-list-empty-state">
                  <div className="schema-object-list-empty-title">{emptyText}</div>
                  <div className="schema-object-list-empty-hint">{emptyHint}</div>
                  <button type="button" className="schema-object-list-empty-btn" disabled={disabled} onClick={addItem}>
                    <Plus size={12} aria-hidden="true" /> {addLabel}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )
    }

    if (field.kind === 'modal') {
      return (
        <div className={`schema-row ${disabled ? 'is-disabled' : ''}`}>
          {commonLabel}
          <button type="button" className="schema-row-control schema-button" disabled={disabled} onClick={() => onOpenModal(field)}>
            {localizeText(field.buttonLabel, field.buttonLabelI18n) || label}
          </button>
        </div>
      )
    }

    return null
  }

  const undoBanner = undo && (
    <SurfaceStatus>{translate(locale, 'scripts', 'settingsDeleted')} · <button type="button" onClick={() => {
      const items = getObjectList(latestRecord.current[undo.key])
      if (!undo.item.id || !items.some((item) => item.id === undo.item.id)) {
        const next = [...items]
        next.splice(Math.min(undo.index, next.length), 0, undo.item)
        setFieldValue(undo.key, next)
      }
      setUndo(null)
    }}>{translate(locale, 'scripts', 'settingsUndo')}</button></SurfaceStatus>
  )

  if (layout === 'list-subpage' || layout === 'inline-list') {
    const { toolbarEntries, listEntry } = partitionFullBleedSchema(schema, layout === 'inline-list')
    return (
      <div className="schema-settings schema-settings--full-bleed">
        {undoBanner}
        {toolbarEntries.length > 0 && (
          <div className="schema-inline-toolbar">
            {toolbarEntries.map(({ sectionId, field }) => {
              const fieldKey = field.kind === 'modal' || field.kind === 'action' ? field.id : field.key
              const label = localizeText(field.label, field.labelI18n)
              const disabled = Boolean(field.disabled || permissionReason(permissions, field.requires, locale))
              return (
                <div
                  key={fieldKey}
                  className={`schema-inline-toolbar-item ${disabled ? 'is-disabled' : ''}`}
                  data-settings-section-id={sectionId}
                  data-settings-field-key={fieldKey}
                  data-settings-field-kind={field.kind}
                  data-settings-field-disabled={disabled}
                  tabIndex={-1}
                >
                  <span className="schema-inline-toolbar-label">{label}</span>
                  {field.kind === 'switch' && (
                    <Switch checked={Boolean(record[field.key])} disabled={disabled} aria-label={label} onCheckedChange={(next) => setFieldValue(field.key, next)} />
                  )}
                  {field.kind === 'select' && (
                    renderSelectControl(label, String(record[field.key] ?? ''), resolveSelectOptions(field, record), (next) => setFieldValue(field.key, next), disabled)
                  )}
                  {field.kind === 'number' && (() => {
                    const scale = field.storageScale && field.storageScale > 0 ? field.storageScale : 1
                    const rawValue = typeof record[field.key] === 'number' ? Number(record[field.key]) : 0
                    const displayValue = scale === 1 ? rawValue : Number((rawValue / scale).toFixed(6))
                    const unitLabel = localizeText(field.unit, field.unitI18n)
                    return (
                      <span className="plugin-settings-num-field-row">
                        <NumberField value={Number.isFinite(displayValue) ? displayValue : 0} min={field.min} max={field.max} step={field.step} disabled={disabled} aria-label={label} onChange={(next) => { const clamped = clampNumber(next, field.min, field.max); setFieldValue(field.key, scale === 1 ? clamped : Math.round(clamped * scale)) }} />
                        {unitLabel && <span className="plugin-settings-num-unit">{unitLabel}</span>}
                      </span>
                    )
                  })()}
                </div>
              )
            })}
          </div>
        )}
        {listEntry && (
          <section className="schema-section schema-section--full-bleed" data-settings-section-id={listEntry.sectionId} tabIndex={-1}>
            <div
              className="schema-field schema-field-object-list schema-field--full-bleed"
              data-settings-field-key={listEntry.field.kind === 'modal' || listEntry.field.kind === 'action' ? listEntry.field.id : listEntry.field.key}
              data-settings-field-kind={listEntry.field.kind}
              data-settings-field-disabled={Boolean(listEntry.field.disabled || permissionReason(permissions, listEntry.field.requires, locale))}
            >
              {renderField(listEntry.field)}
            </div>
          </section>
        )}
      </div>
    )
  }

  return (
    <div className="schema-settings">
      {undoBanner}
      {schema.sections.map((section) => {
        const fields = section.fields.filter(isRenderableField)
        if (fields.length === 0) return null
        const sectionTitle = localizeText(section.title, section.titleI18n)
        const sectionDesc = localizeText(section.description, section.descriptionI18n)
        const soleFieldLabel = fields.length === 1 ? localizeText(fields[0].label, fields[0].labelI18n) : ''
        const showSectionTitle = Boolean(sectionTitle) && (!soleFieldLabel || soleFieldLabel !== sectionTitle)
        return (
          <section key={section.id} className="schema-section" data-settings-section-id={section.id} tabIndex={-1}>
            {(showSectionTitle || sectionDesc) && (
              <header className="schema-section-header">
                {showSectionTitle && <h3>{sectionTitle}</h3>}
                {sectionDesc && <p>{sectionDesc}</p>}
              </header>
            )}
            <div className="schema-section-body">
              {fields.map((field) => (
                <div
                  key={field.kind === 'modal' || field.kind === 'action' ? field.id : field.key}
                  className={`schema-field schema-field-${field.kind}`}
                  data-settings-field-key={field.kind === 'modal' || field.kind === 'action' ? field.id : field.key}
                  data-settings-field-kind={field.kind}
                  data-settings-field-disabled={Boolean(field.disabled || permissionReason(permissions, field.requires, locale))}
                >
                  {renderField(field)}
                </div>
              ))}
            </div>
          </section>
        )
      })}
    </div>
  )
}
