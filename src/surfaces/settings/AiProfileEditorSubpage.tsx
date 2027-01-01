import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  PlugZap,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import type { useT } from '../../i18n'
import { registerLocalEscapeLayer } from '../../utils/localEscapeLayer'
import { holdSettingsDraft } from '../../workspace/settingsWindow'
import { OPENAI_PROFILE_PRESETS, parseModelsInput, type ProfileDraft } from './aiProfileDraft'

type AiProfileEditorSubpageProps = {
  draft: ProfileDraft
  setDraft: Dispatch<SetStateAction<ProfileDraft | null>>
  t: ReturnType<typeof useT>
  saving: boolean
  testingDraft: boolean
  deletingId: string | null
  confirmDeleteId: string | null
  showApiKey: boolean
  setShowApiKey: Dispatch<SetStateAction<boolean>>
  modelsExpanded: boolean
  setModelsExpanded: Dispatch<SetStateAction<boolean>>
  testResult: { ok: boolean; text: string } | null
  setTestResult: Dispatch<SetStateAction<{ ok: boolean; text: string } | null>>
  onClose: () => void
  onDelete: (id: string) => void
  onTest: () => void
  onSave: () => void
}

export function AiProfileEditorSubpage({
  draft,
  setDraft,
  t,
  saving,
  testingDraft,
  deletingId,
  confirmDeleteId,
  showApiKey,
  setShowApiKey,
  modelsExpanded,
  setModelsExpanded,
  testResult,
  setTestResult,
  onClose,
  onDelete,
  onTest,
  onSave,
}: AiProfileEditorSubpageProps) {
  const customModelCount = parseModelsInput(draft.modelsText).length
  const isEditing = Boolean(draft.id)
  const confirmingCurrentDelete = Boolean(draft.id && confirmDeleteId === draft.id)
  const [openedDraft] = useState(draft)
  const edited = saving || (Object.keys(draft) as (keyof ProfileDraft)[]).some((key) => draft[key] !== openedDraft[key])
  useEffect(() => (edited ? holdSettingsDraft() : undefined), [edited])
  const rootRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  const busyRef = useRef(saving || testingDraft)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
    busyRef.current = saving || testingDraft
  })

  useLayoutEffect(() => {
    const node = rootRef.current
    if (!node) return
    return registerLocalEscapeLayer({
      trigger: node,
      popup: node,
      isCurrent: () => true,
      isComposing: () => false,
      dismiss: () => {
        if (!busyRef.current) onCloseRef.current()
      },
    })
  }, [])

  return (
    <div ref={rootRef} className="sscroll ai-subpage" data-launcher-scrollable>
      <div className="ai-subpage-header">
        <div className="ai-subpage-title-group">
          <button
            type="button"
            className="ai-back-btn"
            disabled={saving || testingDraft}
            onClick={onClose}
            aria-label={t('aiProfileBack')}
          >
            <ArrowLeft size={14} />
            <span>{t('aiProfileBack')}</span>
          </button>
          <span className="ai-subpage-sep" aria-hidden="true">/</span>
          <h2 className="ai-subpage-title">{t(isEditing ? 'aiProfileEditTitle' : 'aiProfileNew')}</h2>
        </div>
        {isEditing && draft.id && (
          <button
            type="button"
            className={`ai-action-btn${confirmingCurrentDelete ? ' is-danger' : ' is-ghost-danger'}`}
            disabled={saving || testingDraft || deletingId === draft.id}
            onClick={() => onDelete(draft.id!)}
          >
            <Trash2 size={12} />
            <span>{t(confirmingCurrentDelete ? 'aiProfileDeleteConfirm' : 'aiProfileDelete')}</span>
          </button>
        )}
      </div>

      {!isEditing && (
        <div className="ai-preset-bar" role="tablist" aria-label={t('aiProfilePresets')}>
          {OPENAI_PROFILE_PRESETS.map((preset) => {
            const active = draft.presetId === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`ai-preset-seg${active ? ' is-active' : ''}`}
                onClick={() => {
                  setTestResult(null)
                  setModelsExpanded(Boolean(preset.models))
                  setDraft((prev) => prev ? {
                    ...prev,
                    presetId: preset.id,
                    name: preset.name,
                    baseUrl: preset.baseUrl,
                    modelsText: preset.models,
                  } : prev)
                }}
              >
                {preset.name}
              </button>
            )
          })}
          <button
            type="button"
            role="tab"
            aria-selected={draft.presetId === 'custom'}
            className={`ai-preset-seg${draft.presetId === 'custom' ? ' is-active' : ''}`}
            onClick={() => {
              setTestResult(null)
              setModelsExpanded(false)
              setDraft((prev) => prev ? {
                ...prev,
                presetId: 'custom',
                name: '',
                baseUrl: '',
                modelsText: '',
              } : prev)
            }}
          >
            {t('aiProfilePresetCustom')}
          </button>
        </div>
      )}

      <div className="scard ai-form-card">
        <div className="ai-form-row ai-form-row--split">
          <label className="ai-field">
            <span className="ai-field-label">{t('aiProfileName')}</span>
            <div className="ai-input-shell">
              <input
                type="text"
                value={draft.name}
                placeholder={t('aiProfileNamePlaceholder')}
                onChange={(event) => {
                  setTestResult(null)
                  setDraft((prev) => prev ? { ...prev, name: event.target.value } : prev)
                }}
              />
            </div>
          </label>
          <label className="ai-field">
            <span className="ai-field-label">{t('aiProfileBaseUrl')}</span>
            <div className="ai-input-shell">
              <input
                type="url"
                className="ai-mono"
                value={draft.baseUrl}
                placeholder={t('aiProfileBaseUrlPlaceholder')}
                onChange={(event) => {
                  setTestResult(null)
                  setDraft((prev) => prev ? { ...prev, baseUrl: event.target.value } : prev)
                }}
              />
            </div>
          </label>
        </div>

        <div className="ai-form-row">
          <div className="ai-field">
            <div className="ai-field-label-row">
              <span className="ai-field-label">{t('aiProfileApiKey')}</span>
              {draft.hasExistingKey && (
                <button
                  type="button"
                  className={`ai-inline-link${draft.clearApiKey ? ' is-active' : ''}`}
                  onClick={() => {
                    setTestResult(null)
                    setDraft((prev) => prev ? {
                      ...prev,
                      clearApiKey: !prev.clearApiKey,
                      apiKey: !prev.clearApiKey ? '' : prev.apiKey,
                    } : prev)
                  }}
                >
                  {t(draft.clearApiKey ? 'aiProfileUndoClearKey' : 'aiProfileClearKey')}
                </button>
              )}
            </div>
            <div className={`ai-input-shell${draft.clearApiKey ? ' is-disabled' : ''}`}>
              <input
                type={showApiKey && (!isEditing || draft.apiKey.length > 0) ? 'text' : 'password'}
                className="ai-mono"
                value={draft.apiKey}
                disabled={draft.clearApiKey}
                autoComplete="off"
                spellCheck={false}
                placeholder={draft.clearApiKey
                  ? t('aiProfileKeyClearedPlaceholder')
                  : draft.hasExistingKey
                    ? t('aiProfileApiKeyKeepPlaceholder')
                    : t('aiProfileApiKeyPlaceholder')}
                onChange={(event) => {
                  setTestResult(null)
                  setDraft((prev) => prev ? { ...prev, apiKey: event.target.value } : prev)
                }}
              />
              {(!isEditing || draft.apiKey.length > 0) && (
                <button
                  type="button"
                  className="ai-input-icon-btn"
                  disabled={draft.clearApiKey}
                  aria-label={t(showApiKey ? 'aiProfileHideKey' : 'aiProfileShowKey')}
                  onClick={() => setShowApiKey((current) => !current)}
                >
                  {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="ai-form-row ai-form-row--collapsible">
          <button
            type="button"
            className="ai-collapsible-trigger"
            aria-expanded={modelsExpanded}
            onClick={() => setModelsExpanded((current) => !current)}
          >
            <span className="ai-collapsible-left">
              <ChevronRight size={13} className={`ai-chevron${modelsExpanded ? ' is-open' : ''}`} />
              <span className="ai-field-label">{t('aiProfileModels')}</span>
            </span>
            <span className="ai-collapsible-summary">
              {customModelCount > 0
                ? t('aiProfileModelsCountSummary', { count: customModelCount })
                : t('aiProfileModelsAutoSummary')}
            </span>
          </button>
          {modelsExpanded && (
            <div className="ai-collapsible-body">
              <div className="ai-input-shell">
                <input
                  type="text"
                  className="ai-mono"
                  value={draft.modelsText}
                  placeholder={t('aiProfileModelsPlaceholder')}
                  onChange={(event) => {
                    setTestResult(null)
                    setDraft((prev) => prev ? { ...prev, modelsText: event.target.value } : prev)
                  }}
                />
              </div>
              <span className="ai-field-hint">{t('aiProfileModelsHint')}</span>
            </div>
          )}
        </div>
      </div>

      {testResult && (
        <div className="ai-test-banner" data-ok={testResult.ok ? 'true' : 'false'} role="status" aria-live="polite">
          {testResult.ok ? <Check size={13} /> : <AlertCircle size={13} />}
          <span>{testResult.text}</span>
        </div>
      )}

      <div className="ai-subpage-footer">
        <button
          type="button"
          className="ai-action-btn"
          disabled={saving || testingDraft}
          onClick={onTest}
        >
          {testingDraft ? <RefreshCw size={12} className="animate-spin" /> : <PlugZap size={12} />}
          <span>{t(testingDraft ? 'aiProfileTesting' : 'aiProfileTest')}</span>
        </button>
        <div className="ai-subpage-footer-right">
          <button
            type="button"
            className="ai-action-btn is-ghost"
            disabled={saving || testingDraft}
            onClick={onClose}
          >
            {t('aiProfileCancel')}
          </button>
          <button
            type="button"
            className="ai-action-btn is-primary"
            disabled={saving || testingDraft}
            onClick={onSave}
          >
            {saving ? <RefreshCw size={12} className="animate-spin" /> : <Check size={12} />}
            <span>{t(saving ? 'aiProfileSaving' : 'aiProfileSave')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
