import '../SettingsContent.css'
import './AiServicesSection.css'
import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  Cpu,
  Gauge,
  KeyRound,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from 'lucide-react'
import { useAppStore } from '../../store'
import { useT } from '../../i18n'
import {
  deleteAiProfile,
  listAiProfiles,
  listAiProviders,
  refreshAiProvider,
  saveAiProfile,
  testAiProfile,
} from '../../workspace/ai/runtime'
import type { AiOpenAiProfileSummary, AiProviderDescriptor } from '../../workspace/ai/types'
import { showToast } from '../../workspace/toast'
import { SettingsOptionSelect, SettingGroup, SettingsListRow } from './SettingsPrimitives'
import { formatTokenCount, formatUserFacingError } from './settingsShared'
import {
  OPENAI_PROFILE_PRESETS,
  describeStatusBadge,
  describeStatusReason,
  emptyDraft,
  formatEndpointDisplay,
  parseModelsInput,
  type ProfileDraft,
  type ProfilePreset,
} from './aiProfileDraft'
import { AiProfileEditorSubpage } from './AiProfileEditorSubpage'

function AiProviderSkeleton({ label, count = 2 }: { label: string; count?: number }) {
  if (count <= 0) return null
  return (
    <div className="ai-provider-skeleton" aria-label={label} aria-busy="true" role="status">
      {Array.from({ length: count }, (_, index) => (
        <div className="srow" key={index} aria-hidden="true">
          <div className="ai-provider-skeleton-icon" />
          <div className="s-main">
            <div className="ai-provider-skeleton-line ai-provider-skeleton-name" />
            <div className="ai-provider-skeleton-line ai-provider-skeleton-desc" />
          </div>
          <div className="ai-provider-skeleton-action" />
        </div>
      ))}
    </div>
  )
}

export function AiSubscriptionsContent() {
  const aiDefaultProviderId = useAppStore((s) => s.settings.aiDefaultProviderId)
  const aiDefaultAgentId = useAppStore((s) => s.settings.aiDefaultAgentId)
  const aiDefaultEffort = useAppStore((s) => s.settings.aiDefaultEffort)
  const updateSetting = useAppStore((s) => s.updateSetting)
  const t = useT('settings')
  const [profiles, setProfiles] = useState<AiOpenAiProfileSummary[]>([])
  const [providers, setProviders] = useState<AiProviderDescriptor[]>([])
  const providerOrderRef = useRef(new Map<string, number>())
  const [initialLoading, setInitialLoading] = useState(true)
  const [pendingProviderCount, setPendingProviderCount] = useState(0)
  const [testingProfileId, setTestingProfileId] = useState<string | null>(null)
  const [draft, setDraft] = useState<ProfileDraft | null>(null)
  const [showApiKey, setShowApiKey] = useState(false)
  const [modelsExpanded, setModelsExpanded] = useState(false)
  const [testingDraft, setTestingDraft] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const refreshProvider = async (providerId: string) => {
    const provider = await refreshAiProvider(providerId)
    if (provider) {
      setProviders((current) => {
        const exists = current.some((item) => item.id === providerId)
        return exists
          ? current.map((item) => item.id === providerId ? provider : item)
          : [...current, provider]
      })
    }
  }

  const handleTestSavedProfile = async (profile: AiOpenAiProfileSummary) => {
    setConfirmDeleteId(null)
    setTestingProfileId(profile.id)
    try {
      const result = await testAiProfile({
        id: profile.id,
        baseUrl: profile.baseUrl,
        models: profile.models,
      })
      await refreshProvider(profile.id).catch(() => {})
      if (result.ok) {
        const message = result.models.length > 0
          ? t('aiProfileTestSuccess', { count: result.models.length, ms: result.latencyMs })
          : t('aiProfileTestSuccessCustom', { ms: result.latencyMs })
        showToast(message, 'success')
      } else {
        const detail = describeStatusReason(result.reason, result.message, t)
        showToast(t('aiProfileTestFailed', { message: detail }), 'error')
      }
    } catch (error) {
      showToast(t('aiProfileTestFailed', { message: formatUserFacingError(error).short }), 'error')
    } finally {
      setTestingProfileId(null)
    }
  }

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const nextProfiles = await listAiProfiles(true)
        if (cancelled) return
        setProfiles(nextProfiles)
        setPendingProviderCount(nextProfiles.length)
        const nextProviders = await listAiProviders((provider, _completed, total, index) => {
          if (cancelled) return
          providerOrderRef.current.set(provider.id, index)
          setProviders((current) => {
            const visible = [...current.filter((item) => item.id !== provider.id), provider]
              .sort((left, right) => (providerOrderRef.current.get(left.id) ?? 0) - (providerOrderRef.current.get(right.id) ?? 0))
            setPendingProviderCount(Math.max(0, total - visible.length))
            return visible
          })
        })
        if (!cancelled) setProviders(nextProviders)
      } catch (error) {
        if (!cancelled) {
          showToast(t('aiRefreshFailed', { message: formatUserFacingError(error).short }), 'error')
        }
      } finally {
        if (!cancelled) setInitialLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [t])

  useEffect(() => {
    if (initialLoading || providers.length === 0) return
    const ready = providers.filter((item) => item.status === 'ready')
    const configured = providers.find((item) => item.id === aiDefaultProviderId)
    if (!configured || (configured.status !== 'ready' && ready.length > 0)) {
      const next = ready.find((item) => item.isDefault) ?? ready[0]
      if (next && next.id !== aiDefaultProviderId) {
        updateSetting('aiDefaultProviderId', next.id)
        const nextModel = next.agents.find((item) => item.isDefault) ?? next.agents[0]
        updateSetting('aiDefaultAgentId', nextModel?.id)
      }
      return
    }
    if (
      configured.status === 'ready'
      && configured.agents.length > 0
      && (!aiDefaultAgentId || !configured.agents.some((item) => item.id === aiDefaultAgentId))
    ) {
      const nextModel = configured.agents.find((item) => item.isDefault) ?? configured.agents[0]
      if (nextModel?.id) updateSetting('aiDefaultAgentId', nextModel.id)
    }
  }, [initialLoading, providers, aiDefaultProviderId, aiDefaultAgentId, updateSetting])

  const closeEditor = () => {
    setDraft(null)
    setShowApiKey(false)
    setTestResult(null)
    setConfirmDeleteId(null)
    setModelsExpanded(false)
  }

  const openCreateEditor = (preset?: ProfilePreset) => {
    const initialPreset = preset ?? OPENAI_PROFILE_PRESETS[0]
    setConfirmDeleteId(null)
    setShowApiKey(false)
    setTestResult(null)
    setModelsExpanded(Boolean(initialPreset?.models))
    setDraft(emptyDraft(preset === undefined ? initialPreset : preset))
  }

  const openCustomCreateEditor = () => {
    setConfirmDeleteId(null)
    setShowApiKey(false)
    setTestResult(null)
    setModelsExpanded(false)
    setDraft(emptyDraft())
  }

  const openEditEditor = (profile: AiOpenAiProfileSummary) => {
    setConfirmDeleteId(null)
    setShowApiKey(false)
    setTestResult(null)
    setModelsExpanded(profile.models.length > 0)
    setDraft({
      id: profile.id,
      name: profile.name,
      baseUrl: profile.baseUrl,
      apiKey: '',
      clearApiKey: false,
      hasExistingKey: profile.hasApiKey,
      modelsText: profile.models.join(', '),
    })
  }

  const handleTestDraft = async () => {
    if (!draft) return
    const baseUrl = draft.baseUrl.trim()
    if (!baseUrl) {
      setTestResult({ ok: false, text: t('aiProfileValidationRequired') })
      return
    }
    setTestingDraft(true)
    setTestResult(null)
    try {
      const result = await testAiProfile({
        id: draft.id,
        baseUrl,
        apiKey: draft.clearApiKey ? undefined : (draft.apiKey.trim() || undefined),
        clearApiKey: draft.clearApiKey,
        models: parseModelsInput(draft.modelsText),
      })
      if (result.ok) {
        const text = result.models.length > 0
          ? t('aiProfileTestSuccess', { count: result.models.length, ms: result.latencyMs })
          : t('aiProfileTestSuccessCustom', { ms: result.latencyMs })
        setTestResult({ ok: true, text })
      } else {
        const detail = describeStatusReason(result.reason, result.message, t, draft.apiKey)
        setTestResult({ ok: false, text: t('aiProfileTestFailed', { message: detail }) })
      }
    } catch (error) {
      const message = formatUserFacingError(error, 160, draft.apiKey).short
      setTestResult({ ok: false, text: t('aiProfileTestFailed', { message }) })
    } finally {
      setTestingDraft(false)
    }
  }

  const handleSaveDraft = async () => {
    if (!draft) return
    const name = draft.name.trim()
    const baseUrl = draft.baseUrl.trim()
    if (!name || !baseUrl) {
      showToast(t('aiProfileValidationRequired'), 'error')
      return
    }
    setSaving(true)
    try {
      const saved = await saveAiProfile({
        id: draft.id,
        name,
        baseUrl,
        apiKey: draft.clearApiKey ? undefined : (draft.apiKey.trim() || undefined),
        clearApiKey: draft.clearApiKey,
        models: parseModelsInput(draft.modelsText),
      })
      const nextProfiles = await listAiProfiles(true)
      setProfiles(nextProfiles)
      const descriptor = await refreshAiProvider(saved.id)
      setProviders((current) => {
        if (!descriptor) return current
        const exists = current.some((item) => item.id === saved.id)
        return exists
          ? current.map((item) => item.id === saved.id ? descriptor : item)
          : [...current, descriptor]
      })
      const currentDefaultExists = aiDefaultProviderId != null
        && (nextProfiles.some((item) => item.id === aiDefaultProviderId)
          || providers.some((item) => item.id === aiDefaultProviderId))
      if (!currentDefaultExists) {
        updateSetting('aiDefaultProviderId', saved.id)
        const firstModel = descriptor?.agents[0]?.id ?? saved.models[0]
        updateSetting('aiDefaultAgentId', firstModel)
      } else if (
        aiDefaultProviderId === saved.id
        && descriptor?.status === 'ready'
        && descriptor.agents.length > 0
        && (!aiDefaultAgentId || !descriptor.agents.some((item) => item.id === aiDefaultAgentId))
      ) {
        updateSetting('aiDefaultAgentId', descriptor.agents[0].id)
      }
      closeEditor()
      showToast(t('aiProfileSaved'), 'success')
    } catch (error) {
      showToast(t('aiProfileSaveFailed', { message: formatUserFacingError(error, 160, draft.apiKey).short }), 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteProfile = async (profileId: string) => {
    if (confirmDeleteId !== profileId) {
      setConfirmDeleteId(profileId)
      return
    }
    setDeletingId(profileId)
    try {
      await deleteAiProfile(profileId)
      const nextProfiles = await listAiProfiles(true)
      setProfiles(nextProfiles)
      setProviders((current) => current.filter((item) => item.id !== profileId))
      if (draft?.id === profileId) closeEditor()
      if (aiDefaultProviderId === profileId) {
        updateSetting('aiDefaultProviderId', nextProfiles[0]?.id)
        updateSetting('aiDefaultAgentId', undefined)
      }
      setConfirmDeleteId(null)
      showToast(t('aiProfileDeleted'), 'info')
    } catch (error) {
      showToast(t('aiProfileDeleteFailed', { message: formatUserFacingError(error).short }), 'error')
    } finally {
      setDeletingId(null)
    }
  }

  if (draft) {
    return (
      <AiProfileEditorSubpage
        draft={draft}
        setDraft={setDraft}
        t={t}
        saving={saving}
        testingDraft={testingDraft}
        deletingId={deletingId}
        confirmDeleteId={confirmDeleteId}
        showApiKey={showApiKey}
        setShowApiKey={setShowApiKey}
        modelsExpanded={modelsExpanded}
        setModelsExpanded={setModelsExpanded}
        testResult={testResult}
        setTestResult={setTestResult}
        onClose={closeEditor}
        onDelete={(id) => void handleDeleteProfile(id)}
        onTest={() => void handleTestDraft()}
        onSave={() => void handleSaveDraft()}
      />
    )
  }

  const providerById = new Map(providers.map((item) => [item.id, item]))
  const readyProviders = providers.filter((item) => item.status === 'ready')
  const configuredProvider = providers.find((item) => item.id === aiDefaultProviderId)
  const keepConfiguredDefault = initialLoading && aiDefaultProviderId != null
  const defaultProvider = keepConfiguredDefault
    ? configuredProvider
    : readyProviders.find((item) => item.id === aiDefaultProviderId)
      ?? readyProviders.find((item) => item.isDefault)
      ?? readyProviders[0]
  const providerOptions = readyProviders.map((item) => ({ value: item.id, label: item.name }))
  if (!keepConfiguredDefault && !defaultProvider && readyProviders.length) {
    providerOptions.unshift({ value: '', label: t('aiChooseProvider') })
  }
  if (keepConfiguredDefault && aiDefaultProviderId && !providerOptions.some((item) => item.value === aiDefaultProviderId)) {
    providerOptions.unshift({
      value: aiDefaultProviderId,
      label: `${configuredProvider?.name ?? aiDefaultProviderId} · ${t(initialLoading && !configuredProvider ? 'aiSelectionLoading' : 'aiSelectionUnavailable')}`,
    })
  }
  const agents = defaultProvider?.agents ?? []
  const selectedAgentId = aiDefaultAgentId
    ?? (keepConfiguredDefault ? '' : agents.find((item) => item.isDefault)?.id ?? agents[0]?.id ?? '')
  const selectedAgent = agents.find((item) => item.id === selectedAgentId)
  const agentOptions = agents.map((item) => ({
    value: item.id,
    label: item.contextWindow
      ? `${item.name} · ${t('aiContextWindow', { tokens: formatTokenCount(item.contextWindow) })}`
      : item.name,
  }))
  if (selectedAgentId && !selectedAgent && keepConfiguredDefault) {
    agentOptions.unshift({ value: selectedAgentId, label: `${selectedAgentId} · ${t('aiSelectionUnavailable')}` })
  }
  const effortUnsupported = selectedAgent?.supportedEfforts.length === 0
  const effortUnknown = !selectedAgent
  const effortDisabled = effortUnsupported || effortUnknown
  const effortOptions = effortDisabled
    ? []
    : [
      { value: 'default', label: t('aiEffort_default') },
      ...selectedAgent.supportedEfforts.map((value) => ({
        value,
        label: t(`aiEffort_${value}`),
      })),
    ]

  return (
    <div className="sscroll" data-launcher-scrollable>
      <div className="sgroup">
        <div className="ai-section-head">
          <div className="sgroup-label">{t('aiSubscriptionManagement')}</div>
          {profiles.length > 0 && (
            <button type="button" className="ai-action-btn is-primary is-compact" onClick={() => openCreateEditor()}>
              <Plus size={12} />
              <span>{t('aiProfileAdd')}</span>
            </button>
          )}
        </div>
        <div className="scard">
          {profiles.map((profile) => {
            const descriptor = providerById.get(profile.id)
            const badge = describeStatusBadge(descriptor, t)
            const testing = testingProfileId === profile.id
            const isDeleting = deletingId === profile.id
            const confirmingDelete = confirmDeleteId === profile.id
            const keyLabel = profile.hasApiKey ? t('aiKeySaved') : t('aiKeyNotSet')
            return (
              <div className="ai-profile-row" key={profile.id}>
                <div className="ai-profile-badge-ico" data-tone={badge.tone} aria-hidden="true">
                  {badge.tone === 'ready'
                    ? <Check size={14} strokeWidth={2.2} />
                    : badge.tone === 'error'
                      ? <AlertCircle size={14} strokeWidth={2} />
                      : <KeyRound size={14} strokeWidth={2} />}
                </div>
                <div className="ai-profile-meta">
                  <div className="ai-profile-title-line">
                    <span className="ai-profile-name">{profile.name}</span>
                    <span className="ai-status-pill" data-tone={badge.tone}>{badge.label}</span>
                  </div>
                  <div className="ai-profile-subline">
                    <span className="ai-profile-endpoint ai-mono" title={profile.baseUrl}>{formatEndpointDisplay(profile.baseUrl)}</span>
                    <span aria-hidden="true">·</span>
                    <span>{keyLabel}</span>
                  </div>
                </div>
                <div className="ai-profile-actions">
                  <button
                    type="button"
                    className="ai-action-btn is-compact"
                    disabled={testing || saving || isDeleting}
                    onClick={() => void handleTestSavedProfile(profile)}
                    aria-label={t('aiProfileTest')}
                    title={t('aiProfileTest')}
                  >
                    {testing ? <RefreshCw size={11} className="animate-spin" /> : <PlugZap size={11} />}
                    <span>{t(testing ? 'aiProfileTesting' : 'aiProfileTest')}</span>
                  </button>
                  <button
                    type="button"
                    className="ai-icon-btn"
                    disabled={saving || isDeleting || testing}
                    onClick={() => openEditEditor(profile)}
                    aria-label={t('aiProfileEdit')}
                    title={t('aiProfileEdit')}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className={confirmingDelete ? 'ai-action-btn is-compact is-danger' : 'ai-icon-btn is-danger-hover'}
                    disabled={saving || isDeleting || testing}
                    onClick={() => void handleDeleteProfile(profile.id)}
                    aria-label={t(confirmingDelete ? 'aiProfileDeleteConfirm' : 'aiProfileDelete')}
                    title={t(confirmingDelete ? 'aiProfileDeleteConfirm' : 'aiProfileDelete')}
                  >
                    <Trash2 size={13} />
                    {confirmingDelete && <span>{t('aiProfileDeleteConfirm')}</span>}
                  </button>
                </div>
              </div>
            )
          })}

          {initialLoading && pendingProviderCount > 0 && (
            <AiProviderSkeleton label={t('aiLoadingProviders')} count={pendingProviderCount} />
          )}

          {!initialLoading && profiles.length === 0 && (
            <div className="ai-empty-state">
              <div className="ai-empty-icon" aria-hidden="true">
                <Server size={16} strokeWidth={1.8} />
              </div>
              <p className="ai-empty-copy">{t('aiProfileEmpty')}</p>
              <div className="ai-empty-presets" aria-label={t('aiProfileQuickStart')}>
                {OPENAI_PROFILE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="ai-action-btn is-compact"
                    onClick={() => openCreateEditor(preset)}
                  >
                    <Plus size={11} />
                    <span>{preset.name}</span>
                  </button>
                ))}
                <button
                  type="button"
                  className="ai-action-btn is-compact"
                  onClick={openCustomCreateEditor}
                >
                  <Plus size={11} />
                  <span>{t('aiProfilePresetCustom')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <SettingGroup title={t('aiDefaults')}>
        <SettingsListRow icon={<Server size={15} strokeWidth={2} />} name={t('aiDefaultProvider')}>
          <SettingsOptionSelect
            label={t('aiDefaultProvider')}
            value={(keepConfiguredDefault ? aiDefaultProviderId : defaultProvider?.id) ?? ''}
            options={providerOptions}
            wide
            disabled={readyProviders.length === 0}
            emptyLabel={t('aiNoProviders')}
            onChange={(value) => {
              if (!value) return
              updateSetting('aiDefaultProviderId', value)
              updateSetting('aiDefaultAgentId', undefined)
            }}
          />
        </SettingsListRow>
        <SettingsListRow icon={<Cpu size={15} strokeWidth={2} />} name={t('aiDefaultAgent')}>
          <SettingsOptionSelect
            label={t('aiDefaultAgent')}
            value={selectedAgentId}
            options={agentOptions}
            wide
            noResultsLabel={t('aiNoMatchingAgents')}
            disabled={agents.length === 0}
            emptyLabel={t('aiNoAgents')}
            onChange={(value) => updateSetting('aiDefaultAgentId', value)}
          />
        </SettingsListRow>
        <SettingsListRow
          icon={<Gauge size={15} strokeWidth={2} />}
          name={t('aiDefaultEffort')}
          desc={!effortUnknown && effortUnsupported ? t('aiEffortUnsupported') : undefined}
        >
          <SettingsOptionSelect
            label={t('aiDefaultEffort')}
            value={effortDisabled ? '' : (aiDefaultEffort || 'default')}
            wide
            disabled={effortDisabled}
            emptyLabel={t(effortUnknown ? 'aiSelectionUnavailable' : 'aiEffortNotApplicable')}
            options={effortOptions}
            onChange={(value) => updateSetting('aiDefaultEffort', value)}
          />
        </SettingsListRow>
      </SettingGroup>
    </div>
  )
}
