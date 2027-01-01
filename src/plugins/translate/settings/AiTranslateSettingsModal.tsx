import { useLayoutEffect, useRef, useState } from 'react'
import type { PluginSettingsModalBodyProps } from '@hiven/plugin'
import { ValueChip } from '@hiven/plugin-ui'
import type { AiGlossary, TranslateProfile, TranslateSettings } from './model'
import { keepSelectedOption } from '../ai/readiness'
import { useAiTranslationReadiness } from '../ai/useReadiness'
import { AiReadinessNotice } from '../ai/AiReadinessNotice'
import { AiGlossaryEditor } from './AiGlossaryEditor'
import '../style.css'

const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

export function AiTranslateSettingsModal({ value, setValue, host, t, context, modalId }: PluginSettingsModalBodyProps<TranslateSettings>) {
  const profiles = value.profiles.filter((profile) => profile.provider === 'ai')
  const [profileId, setProfileId] = useState(String(context?.itemId ?? profiles[0]?.id ?? ''))
  const profile = profiles.find((item) => item.id === profileId) ?? profiles[0]
  const currentRef = useRef({ value, profileId: profile?.id })
  useLayoutEffect(() => {
    currentRef.current = { value, profileId: profile?.id }
  }, [value, profile?.id])
  const { controller, readiness } = useAiTranslationReadiness(host.ai, profile, true)
  const providers = readiness.providers
  const selectedProvider = providers.find((item) => item.id === (profile?.aiProviderId || readiness.result?.providerId))
  const selectedAgent = selectedProvider?.agents.find((item) => item.id === (profile?.aiAgentId || readiness.result?.agentId))
  const efforts = selectedAgent?.supportedEfforts ?? []
  const missing = (id: string) => t('ai.savedUnavailable').replace('{value}', id)

  const updateProfile = (patch: Partial<TranslateProfile>) => {
    if (!profile) return
    setValue({ ...value, profiles: value.profiles.map((item) => item.id === profile.id ? { ...item, ...patch } : item) })
  }
  const saveGlossary = (id: string, aiGlossary: AiGlossary | undefined) => {
    const current = currentRef.current
    if (current.profileId !== id || !current.value.profiles.some((item) => item.id === id && item.provider === 'ai')) {
      throw new Error('Translation profile changed')
    }
    setValue({ ...current.value, profiles: current.value.profiles.map((item) => item.id === id ? { ...item, aiGlossary } : item) })
  }

  if (!profile) return <p className="text-[12px] text-muted-foreground">{t('ai.unavailable')}</p>
  if (modalId === 'ai-glossary') return <AiGlossaryEditor key={profile.id} saved={profile.aiGlossary} t={t} onCommit={next => saveGlossary(profile.id, next)} />
  const providerOptions = keepSelectedOption([
    { value: '', label: t('ai.inherit') },
    ...providers.map((item) => ({ value: item.id, label: `${item.name} · ${t(`ai.providerStatus.${item.status}`)}` })),
  ], profile.aiProviderId || '', missing(profile.aiProviderId || ''))
  const agentOptions = keepSelectedOption([
    { value: '', label: t('ai.inherit') },
    ...(selectedProvider?.agents ?? []).map((item) => ({ value: item.id, label: item.name })),
  ], profile.aiAgentId || '', missing(profile.aiAgentId || ''))
  const effortOptions = keepSelectedOption([
    { value: 'inherit', label: t('ai.inherit') },
    ...EFFORTS.filter((effort) => efforts.includes(effort)).map((effort) => ({ value: effort, label: t(`ai.effort.${effort}`) })),
  ], profile.aiEffort || 'inherit', missing(t(`ai.effort.${profile.aiEffort}`)))

  return (
    <div className="translate-ai-settings">
      <section className="translate-ai-settings__section">
        <header className="translate-glossary-editor__head">
          <h3>{t('ai.modelSection')}</h3>
        </header>
        <div className="translate-ai-settings__card">
          {profiles.length > 1 && (
            <div className="translate-ai-settings__row">
              <span className="translate-ai-settings__label">{t('ai.profile')}</span>
              <ValueChip hideLabel label={t('ai.profile')} value={profile.id} options={profiles.map((item) => ({ value: item.id, label: item.name }))} onChange={(next) => setProfileId(String(next))} />
            </div>
          )}
          <div className="translate-ai-settings__row">
            <span className="translate-ai-settings__label">{t('ai.provider')}</span>
            <ValueChip hideLabel label={t('ai.provider')} value={profile.aiProviderId ?? ''} options={providerOptions} onChange={(next) => updateProfile({ aiProviderId: String(next), aiAgentId: '', aiEffort: 'inherit' })} />
          </div>
          <div className="translate-ai-settings__row">
            <span className="translate-ai-settings__label">{t('ai.model')}</span>
            <ValueChip hideLabel label={t('ai.model')} value={profile.aiAgentId ?? ''} options={agentOptions} onChange={(next) => updateProfile({ aiAgentId: String(next), aiEffort: 'inherit' })} />
          </div>
          <div className="translate-ai-settings__row">
            <span className="translate-ai-settings__label">{t('ai.effort')}</span>
            <ValueChip hideLabel label={t('ai.effort')} value={profile.aiEffort ?? 'inherit'} options={effortOptions} onChange={(next) => updateProfile({ aiEffort: String(next) as TranslateProfile['aiEffort'] })} />
          </div>
        </div>
        <AiReadinessNotice readiness={readiness} t={t} onRefresh={() => void controller.refresh(true)} />
      </section>

      <AiGlossaryEditor key={profile.id} saved={profile.aiGlossary} t={t} onCommit={next => saveGlossary(profile.id, next)} />
    </div>
  )
}
