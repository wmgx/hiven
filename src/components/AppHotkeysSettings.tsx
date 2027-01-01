/**
 * Settings UI for per-app global hotkeys and explicit search aliases.
 */
import './AppHotkeysSettings.css'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { AppWindow, Pencil, Plus, Trash2 } from 'lucide-react'
import { useAppStore } from '../store'
import { t } from '../i18n'
import { ShortcutRecorder } from './ShortcutRecorder'
import type { AppHotkeyBinding } from '../workspace/appHotkeys'
import type { DiscoveredApp } from '../workspace/launcher/types'
import { Combobox } from '../ui/Combobox'
import { TextArea } from '../ui/controls'
import { saveAppHotkey } from '../hotkeys/appHotkeys'
import { holdSettingsDraft } from '../workspace/settingsWindow'
import { showToast } from '../workspace/toast'
import { AppSearchAliasConflictError, findAppSearchAliasConflicts, getAppSearchAliases, parseAppSearchAliasInput, type AppSearchAliasConflict } from '../workspace/appLauncher/appSearchAliases'
import { formatPluginShortcutLabel } from '../utils/formatPluginShortcutLabel'
import { hasTauriBridge } from '../utils/runtimeEnv'
import { searchableFieldsMatch } from '../workspace/searchRanking'

type AliasDraft = { text: string; savedText: string; edited: boolean }

function AppSearchAliasEditor({ app, apps }: { app: DiscoveredApp; apps: readonly DiscoveredApp[] }) {
  const locale = useAppStore((s) => s.locale)
  const aliasMap = useAppStore((s) => s.settings.appSearchAliases)
  const savedAliases = aliasMap[app.appId]
  const setAppSearchAliases = useAppStore((s) => s.setAppSearchAliases)
  const savedText = (savedAliases ?? []).join('\n')
  const [draft, setDraft] = useState<AliasDraft>({ text: savedText, savedText, edited: false })
  const [notice, setNotice] = useState('')
  const [saveError, setSaveError] = useState(false)
  const [saveConflicts, setSaveConflicts] = useState<AppSearchAliasConflict[]>([])
  const fieldId = useId()
  const currentText = draft.edited ? draft.text : savedText
  const currentSavedText = draft.edited ? draft.savedText : savedText
  const parsed = parseAppSearchAliasInput(currentText)
  const conflicts = parsed.ok ? findAppSearchAliasConflicts(app.appId, parsed.aliases, apps, aliasMap) : []
  const shownConflicts = conflicts.length ? conflicts : saveConflicts
  const dirty = draft.edited
  useEffect(() => (dirty ? holdSettingsDraft() : undefined), [dirty])
  const changedElsewhere = dirty && savedText !== currentSavedText
  const validationError = parsed.ok ? '' : t(locale, {
    'too-many': 'settings.appSearchAliasesTooMany',
    'too-long': 'settings.appSearchAliasesTooLong',
    invalid: 'settings.appSearchAliasesInvalid',
  }[parsed.reason])

  const persist = (aliases: string[]) => {
    try {
      setAppSearchAliases(app.appId, aliases, apps)
      setSaveError(false)
      setSaveConflicts([])
      return true
    } catch (error) {
      if (error instanceof AppSearchAliasConflictError) {
        setSaveConflicts(error.conflicts)
        setSaveError(false)
        setNotice('')
        return false
      }
      setSaveError(true)
      setNotice('')
      return false
    }
  }

  const save = () => {
    if (!parsed.ok || conflicts.length || !persist(parsed.aliases)) return
    const text = parsed.aliases.join('\n')
    setDraft({ text, savedText: text, edited: false })
    setNotice('settings.appSearchAliasesSaved')
  }

  const clear = () => {
    setDraft({ text: '', savedText: currentSavedText, edited: true })
    setSaveError(false)
    setNotice('')
    setSaveConflicts([])
  }

  return (
    <>
      <label className="app-hotkeys-field" htmlFor={fieldId}>
        <span>{t(locale, 'settings.appSearchAliasesLabel', { name: app.name })}</span>
        <TextArea
          id={fieldId}
          rows={4}
          value={currentText}
          placeholder={t(locale, 'settings.appSearchAliasesPlaceholder')}
          aria-describedby={[validationError ? `${fieldId}-error` : '', shownConflicts.length ? `${fieldId}-conflicts` : ''].filter(Boolean).join(' ') || undefined}
          aria-invalid={Boolean(validationError || shownConflicts.length)}
          onChange={(event) => {
            setDraft({ text: event.currentTarget.value, savedText: currentSavedText, edited: true })
            setNotice('')
            setSaveError(false)
            setSaveConflicts([])
          }}
        />
      </label>
      {validationError ? <p id={`${fieldId}-error`} className="app-hotkeys-error" role="alert">{validationError}</p> : null}
      {shownConflicts.length > 0 ? (
        <div id={`${fieldId}-conflicts`} className="app-hotkeys-error" role="alert">
          <p>{t(locale, 'settings.appSearchAliasesConflict')}</p>
          <ul>{shownConflicts.map((conflict) => (
            <li key={JSON.stringify([conflict.alias, conflict.appId])}>
              {t(locale, 'settings.appSearchAliasesConflictItem', {
                alias: conflict.alias,
                name: conflict.nameI18n?.[locale] ?? conflict.name,
              })}{conflict.displayPath ? ` (${conflict.displayPath})` : ''}
            </li>
          ))}</ul>
        </div>
      ) : null}
      {changedElsewhere ? <p className="app-hotkeys-empty" role="status">{t(locale, 'settings.appSearchAliasesChanged')}</p> : null}
      <div className="app-hotkeys-actions">
        <button type="button" className="app-hotkeys-add-btn is-primary" disabled={!dirty || !parsed.ok || conflicts.length > 0} onClick={save}>
          {t(locale, 'settings.appSearchAliasesSave')}
        </button>
        <button type="button" className="app-hotkeys-add-btn" disabled={!currentText} onClick={clear}>
          {t(locale, 'settings.appSearchAliasesClear')}
        </button>
        <button type="button" className="app-hotkeys-add-btn is-ghost" disabled={!dirty} onClick={() => {
          setDraft({ text: savedText, savedText, edited: false })
          setSaveError(false)
          setSaveConflicts([])
          setNotice('')
        }}>
          {t(locale, 'settings.appSearchAliasesDiscard')}
        </button>
      </div>
      {saveError ? <p className="app-hotkeys-error" role="alert">{t(locale, 'settings.appSearchAliasesSaveFailed')}</p> : null}
      {notice ? <p className="app-hotkeys-empty" role="status">{t(locale, notice)}</p> : null}
    </>
  )
}

export function AppHotkeysSettings() {
  const locale = useAppStore((s) => s.locale)
  const bindings = useAppStore((s) => s.settings.appHotkeys ?? [])
  const aliasMap = useAppStore((s) => s.settings.appSearchAliases)
  const removeAppHotkey = useAppStore((s) => s.removeAppHotkey)

  const [apps, setApps] = useState<DiscoveredApp[]>([])
  const [selectedAppId, setSelectedAppId] = useState('')
  const [aliasAppId, setAliasAppId] = useState('')
  const [draftAccel, setDraftAccel] = useState('')
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const editVersion = useRef(0)
  const invalidateSave = () => {
    editVersion.current += 1
    setSaving(false)
  }

  useEffect(() => () => { editVersion.current += 1 }, [])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        if (!hasTauriBridge()) {
          if (!cancelled) setApps([])
          return
        }
        const { invoke } = await import('@tauri-apps/api/core')
        const discovered = await invoke<DiscoveredApp[]>('discover_installed_apps')
        if (cancelled) return
        setApps(
          [...(discovered ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
        )
        setLoadError('')
      } catch (error) {
        if (!cancelled) {
          console.warn('[hiven] Failed to load installed apps:', error)
          setLoadError('failed')
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const appOptions = useMemo(() => {
    const nameCounts = new Map<string, number>()
    for (const app of apps) nameCounts.set(app.name, (nameCounts.get(app.name) ?? 0) + 1)
    return apps.map((app) => ({
      value: app.appId,
      label: (nameCounts.get(app.name) ?? 0) > 1 && app.displayPath
        ? `${app.name} (${app.displayPath})`
        : app.name,
    }))
  }, [apps])
  const appsById = useMemo(() => new Map(apps.map((app) => [app.appId, app])), [apps])
  const filterApp = useCallback((option: { value: string }, query: string) => {
    const app = appsById.get(option.value)
    return Boolean(app && searchableFieldsMatch({
      id: '',
      title: app.name,
      titleI18n: app.nameI18n,
      aliases: getAppSearchAliases(app, aliasMap),
    }, query, locale))
  }, [appsById, aliasMap, locale])
  const selectedName = appsById.get(selectedAppId)?.name ?? ''
  const aliasApp = appsById.get(aliasAppId)
  const setAppSearchAliases = useAppStore((s) => s.setAppSearchAliases)
  const configuredAliases = useMemo(() => (
    Object.entries(aliasMap ?? {})
      .filter(([, list]) => Array.isArray(list) && list.length > 0)
      .map(([appId, aliases]) => {
        const app = appsById.get(appId)
        return {
          appId,
          name: app?.nameI18n?.[locale] ?? app?.name ?? appId,
          aliases,
          hasApp: Boolean(app),
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  ), [aliasMap, appsById, locale])

  const handleAdd = useCallback(async () => {
    if (!selectedAppId || !selectedName || !draftAccel.trim()) return
    const binding: AppHotkeyBinding = {
      appId: selectedAppId,
      name: selectedName,
      accelerator: draftAccel.trim(),
      enabled: true,
    }
    const version = ++editVersion.current
    const current = () => editVersion.current === version
    setSaving(true)
    let result: Awaited<ReturnType<typeof saveAppHotkey>> = 'failed'
    try {
      result = await saveAppHotkey(binding, current)
    } catch (error) {
      console.warn('[hiven] app hotkey save failed', error)
    } finally {
      if (current()) setSaving(false)
    }
    if (!current()) return
    if (result === 'saved') setDraftAccel('')
    if (result === 'conflict' || result === 'failed') {
      showToast(t(locale, result === 'conflict'
        ? 'settings.appHotkeysConflict'
        : 'settings.appHotkeysRegistrationFailed', {
        name: binding.name, shortcut: binding.accelerator,
      }), 'error')
    }
  }, [draftAccel, selectedAppId, selectedName, locale])

  return (
    <div className="app-hotkeys-settings">
      {bindings.length === 0 ? (
        <p className="app-hotkeys-empty">{t(locale, 'settings.appHotkeysEmpty')}</p>
      ) : (
        <ul className="app-hotkeys-list">
          {bindings.map((b) => (
            <li key={b.appId} className="app-hotkeys-row">
              <AppWindow size={14} strokeWidth={2} aria-hidden />
              <span className="app-hotkeys-name">{b.name}</span>
              <kbd className="app-hotkeys-acc">{formatPluginShortcutLabel(b.accelerator)}</kbd>
              <button
                type="button"
                className="app-hotkeys-remove"
                onClick={() => { invalidateSave(); removeAppHotkey(b.appId) }}
                aria-label={t(locale, 'settings.appHotkeysRemove')}
              >
                <Trash2 size={14} strokeWidth={2} />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="app-hotkeys-add">
        <label className="app-hotkeys-field">
          <span>{t(locale, 'settings.appHotkeysPickApp')}</span>
          <Combobox
            className="app-hotkeys-app-select"
            value={selectedAppId}
            options={appOptions}
            filter={filterApp}
            placeholder={t(locale, 'settings.appHotkeysFilter')}
            emptyLabel={t(locale, 'settings.appHotkeysSelect')}
            aria-label={t(locale, 'settings.appHotkeysPickApp')}
            onChange={(value) => { invalidateSave(); setSelectedAppId(value) }}
          />
        </label>

        <div className="app-hotkeys-field">
          <span>{t(locale, 'settings.appHotkeysShortcut')}</span>
          <ShortcutRecorder
            value={
              draftAccel
                ? { kind: 'accelerator', accelerator: draftAccel }
                : { kind: 'disabled' }
            }
            allowDoubleModifier={false}
            emptyLabel={t(locale, 'settings.hotkeyRecord')}
            onRecord={(value) => {
              if (value.kind === 'accelerator') { invalidateSave(); setDraftAccel(value.accelerator) }
            }}
            onClear={() => { invalidateSave(); setDraftAccel('') }}
          />
        </div>

        <button
          type="button"
          className="app-hotkeys-add-btn is-primary"
          disabled={saving || !selectedAppId || !draftAccel.trim()}
          onClick={handleAdd}
        >
          <Plus size={14} strokeWidth={2} />
          {t(locale, 'settings.appHotkeysAdd')}
        </button>
      </div>

      <div className="app-hotkeys-add">
        <span className="app-hotkeys-section-title">{t(locale, 'settings.appSearchAliases')}</span>
        {configuredAliases.length > 0 && (
          <ul className="app-hotkeys-list" aria-label={t(locale, 'settings.appSearchAliasesConfigured')}>
            {configuredAliases.map((entry) => (
              <li key={entry.appId} className={`app-hotkeys-row${aliasAppId === entry.appId ? ' is-selected' : ''}`}>
                <AppWindow size={14} strokeWidth={2} aria-hidden />
                <span className="app-hotkeys-name">{entry.name}</span>
                <span className="app-hotkeys-alias-chips">
                  {entry.aliases.slice(0, 3).map((alias) => (
                    <span key={alias} className="app-hotkeys-alias-chip">{alias}</span>
                  ))}
                  {entry.aliases.length > 3 && (
                    <span className="app-hotkeys-alias-chip">+{entry.aliases.length - 3}</span>
                  )}
                </span>
                {entry.hasApp && (
                  <button
                    type="button"
                    className="app-hotkeys-edit"
                    onClick={() => setAliasAppId(entry.appId)}
                    aria-label={`${t(locale, 'settings.appSearchAliasesEdit')} ${entry.name}`}
                    title={t(locale, 'settings.appSearchAliasesEdit')}
                  >
                    <Pencil size={13} strokeWidth={2} />
                  </button>
                )}
                <button
                  type="button"
                  className="app-hotkeys-remove"
                  onClick={() => setAppSearchAliases(entry.appId, [], apps)}
                  aria-label={t(locale, 'settings.appHotkeysRemove')}
                  title={t(locale, 'settings.appHotkeysRemove')}
                >
                  <Trash2 size={14} strokeWidth={2} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className="app-hotkeys-field">
          <span>{t(locale, 'settings.appHotkeysPickApp')}</span>
          <Combobox
            className="app-hotkeys-app-select"
            value={aliasAppId}
            options={appOptions}
            filter={filterApp}
            placeholder={t(locale, 'settings.appHotkeysFilter')}
            emptyLabel={t(locale, 'settings.appHotkeysSelect')}
            aria-label={t(locale, 'settings.appSearchAliasesPickApp')}
            onChange={setAliasAppId}
          />
        </label>
        {aliasApp ? <AppSearchAliasEditor key={aliasApp.appId} app={aliasApp} apps={apps} /> : null}
      </div>

      {loadError ? <p className="app-hotkeys-error" role="alert">{t(locale, 'settings.appHotkeysLoadFailed')}</p> : null}
    </div>
  )
}
