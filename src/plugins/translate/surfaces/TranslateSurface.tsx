import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeftRight, Repeat2, X } from 'lucide-react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, Button, SurfaceHeaderActions, SurfaceStatus, SurfaceError, ValueChip, TextArea } from '@hiven/plugin-ui'
import type { SourceLanguageCode, TargetLanguageCode, TranslateProfile, TranslateSettings } from '../settings/model'
import { currentUsageMonth, isProfileUsable, profileDisplayName } from '../settings/model'
import { profileExecutionKey } from '../settings/executionKey'
import { AiGlossaryValidationError, validateAiGlossary } from '../ai/glossary'
import { useAiTranslationReadiness } from '../ai/useReadiness'
import { AiReadinessNotice } from '../ai/AiReadinessNotice'
import { TranslateError } from '../providers/errors'
import { AiTranslationError, estimateBilledChars, isAutoTranslateReady, resolveSmartTargetLang, translateText } from '../providers/adapters'
import { isCurrentTranslationOutput, type TranslationOutput } from './outputEligibility'
import { evaluateTranslateSend, hasSensitiveTranslateContent, type TranslateSendTrigger } from './sendGuard'
import '../style.css'

const AUTO_TRANSLATE_DEBOUNCE_MS = 800

type TranslateStatus =
  | { kind: 'idle' }
  | { kind: 'unconfigured'; reason: 'profile' | 'credentials' }
  | { kind: 'waiting'; dueAt?: number }
  | { kind: 'translating'; requestId: number }
  | { kind: 'success'; translatedAt: number }
  | { kind: 'stopped' }
  | { kind: 'settings-paused' }
  | { kind: 'secret-blocked' }
  | { kind: 'error'; message: string; messageKey?: string; detail?: string }
  | { kind: 'quota-exceeded'; usedChars: number; limitChars: number }

type TranslationView = {
  identity: string
  outputText: string
  status: TranslateStatus
}

type TranslationRun = {
  id: number
  identity: string
  controller: AbortController
  timer?: number
  aiRevision?: number
}

type CacheEntry = {
  text: string
  billedChars: number
}

type SelectOption<T extends string> = {
  label: string
  value: T
  description?: string
}

type OptionConfig<T extends string> = {
  labelKey: string
  value: T
  descriptionKey?: string
}

const TARGET_LANGUAGE_OPTIONS: Array<OptionConfig<TargetLanguageCode>> = [
  { labelKey: 'language.smart', value: 'smart', descriptionKey: 'language.smart.sub' },
  { labelKey: 'language.zh', value: 'zh' },
  { labelKey: 'language.en', value: 'en' },
  { labelKey: 'language.ja', value: 'ja' },
  { labelKey: 'language.ko', value: 'ko' },
  { labelKey: 'language.fr', value: 'fr' },
  { labelKey: 'language.de', value: 'de' },
  { labelKey: 'language.es', value: 'es' },
]

const SOURCE_LANGUAGE_OPTIONS: Array<OptionConfig<SourceLanguageCode>> = [
  { labelKey: 'language.auto', value: 'auto' },
  { labelKey: 'language.zh', value: 'zh' },
  { labelKey: 'language.en', value: 'en' },
  { labelKey: 'language.ja', value: 'ja' },
  { labelKey: 'language.ko', value: 'ko' },
  { labelKey: 'language.fr', value: 'fr' },
  { labelKey: 'language.de', value: 'de' },
  { labelKey: 'language.es', value: 'es' },
]

function enabledProfiles(settings: TranslateSettings): TranslateProfile[] {
  return settings.profiles.filter((profile) => profile.enabled)
}

function selectInitialProfile(settings: TranslateSettings): TranslateProfile | undefined {
  const enabled = enabledProfiles(settings)
  const usable = enabled.filter(isProfileUsable)
  return usable.find((profile) => profile.id === settings.defaultProfileId) ?? usable[0]
    ?? enabled.find((profile) => profile.id === settings.defaultProfileId) ?? enabled[0]
}

function resetUsageMonth(profile: TranslateProfile, month: string): TranslateProfile {
  if (profile.usedCharsMonth === month) return profile
  return { ...profile, usedCharsMonth: month, usedChars: 0 }
}


function blockedStatusForDecision(reason: 'secret-blocked' | 'ai-gate-missing'): TranslateStatus {
  return reason === 'ai-gate-missing'
    ? { kind: 'error', message: '', messageKey: 'error.ai.sendGateUnavailable' }
    : { kind: 'secret-blocked' }
}

function statusLabel(status: TranslateStatus, t: (key: string) => string): string {
  if (status.kind === 'unconfigured') return t(status.reason === 'credentials' ? 'status.noCredentials' : 'status.noProfile')
  if (status.kind === 'waiting') return t('status.waiting')
  if (status.kind === 'translating') return t('status.translating')
  if (status.kind === 'success') return t('status.success')
  if (status.kind === 'stopped') return t('status.stopped')
  if (status.kind === 'settings-paused') return t('status.settingsPaused')
  if (status.kind === 'secret-blocked') return t('status.secretBlocked')
  if (status.kind === 'error') {
    return t('status.error').replace('{message}', status.messageKey ? t(status.messageKey).replace('{detail}', status.detail ?? '') : status.message)
  }
  if (status.kind === 'quota-exceeded') return t('status.quota')
  return t('status.idle')
}

function optionLabel<T extends string>(options: Array<SelectOption<T>>, value: T): string {
  return options.find((option) => option.value === value)?.label ?? value
}

function localizedOptions<T extends string>(t: (key: string) => string, options: Array<OptionConfig<T>>): Array<SelectOption<T>> {
  return options.map((option) => ({
    label: t(option.labelKey),
    value: option.value,
    description: option.descriptionKey ? t(option.descriptionKey) : undefined,
  }))
}

function profileProviderDescription(profile: TranslateProfile, displayName: string, t: (key: string) => string): string | undefined {
  const providerLabel = profile.provider === 'ai'
    ? (profile.aiAgentId?.trim() || 'AI')
    : profile.provider === 'baidu'
      ? t('profile.name.baidu-default')
      : profile.provider === 'tencent'
        ? t('profile.name.tencent-default')
        : 'DeepL'
  return providerLabel && providerLabel !== displayName ? providerLabel : undefined
}

function formatLimit(value: number): string {
  if (value <= 0) return '∞'
  if (value >= 1000) return `${Math.round(value / 100) / 10}k`
  return value.toLocaleString()
}

export function TranslateSurface(props: PluginSurfaceProps<TranslateSettings>) {
  const { host, settings, t } = props
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const requestIdRef = useRef(0)
  const runRef = useRef<TranslationRun | null>(null)
  const cacheRef = useRef(new Map<string, CacheEntry>())
  const hostRef = useRef(host)
  const tRef = useRef(t)
  const mountedRef = useRef(false)
  const settingsVisitRef = useRef<object | null>(null)
  const autoTranslatePausedRef = useRef(false)
  const [autoTranslatePaused, setAutoTranslatePaused] = useState(false)
  const [appSettingsOpen, setAppSettingsOpen] = useState(false)

  const setPaused = useCallback((paused: boolean) => {
    autoTranslatePausedRef.current = paused
    setAutoTranslatePaused(paused)
  }, [])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      settingsVisitRef.current = null
    }
  }, [])

  const initialProfile = useMemo(() => selectInitialProfile(settings), [settings])
  const [profileId, setProfileId] = useState(initialProfile?.id ?? '')
  const initialText = props.initialText?.trim()
  const [inputText, setInputText] = useState(initialText ?? '')
  const [view, setView] = useState<TranslationView>({ identity: '', outputText: '', status: { kind: 'idle' } })
  const [usageByProfile, setUsageByProfile] = useState(() => new Map(settings.profiles.map((profile) => [profile.id, profile.usedChars])))
  const usageRef = useRef(usageByProfile)

  useEffect(() => {
    let cancelled = false
    void hostRef.current.storage.kv.get<Record<string, number>>('usage.currentMonth').then((stored) => {
      if (cancelled || !stored) return
      setUsageByProfile((current) => {
        const next = new Map(Object.entries(stored))
        if (next.size === current.size && [...next].every(([key, value]) => current.get(key) === value)) {
          return current
        }
        return next
      })
    }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  const profiles = useMemo(() => enabledProfiles(settings), [settings])
  const sourceOptions = useMemo(() => localizedOptions(t, SOURCE_LANGUAGE_OPTIONS), [t])
  const targetOptions = useMemo(() => localizedOptions(t, TARGET_LANGUAGE_OPTIONS), [t])
  const profileOptions = useMemo<Array<SelectOption<string>>>(
    () => profiles.map((profile) => {
      const label = profileDisplayName(profile, t)
      return {
        label,
        value: profile.id,
        description: profileProviderDescription(profile, label, t),
      }
    }),
    [profiles, t],
  )
  const activeProfile = useMemo(
    () => profiles.find((profile) => profile.id === profileId) ?? initialProfile,
    [profiles, profileId, initialProfile],
  )
  const langScopeKey = `${activeProfile?.id ?? ''}:${settings.defaultTargetLang}`
  const defaultSourceLang: SourceLanguageCode = activeProfile?.defaultSourceLang ?? 'auto'
  const defaultTargetLang: TargetLanguageCode = !activeProfile
    ? (settings.defaultTargetLang ?? 'smart')
    : activeProfile.defaultTargetLang === 'smart'
      ? settings.defaultTargetLang
      : activeProfile.defaultTargetLang
  const [sourceLangOverride, setSourceLangOverride] = useState<{ scope: string; value: SourceLanguageCode } | null>(null)
  const [targetLangOverride, setTargetLangOverride] = useState<{ scope: string; value: TargetLanguageCode } | null>(null)
  const sourceLang = sourceLangOverride?.scope === langScopeKey ? sourceLangOverride.value : defaultSourceLang
  const targetLang = targetLangOverride?.scope === langScopeKey ? targetLangOverride.value : defaultTargetLang

  const { controller: readinessController, readiness } = useAiTranslationReadiness(host.ai, activeProfile)
  const profileRef = useRef(activeProfile)
  const translateProfileKey = profileExecutionKey(activeProfile)
  const aiReadinessRevision = activeProfile?.provider === 'ai' ? readiness.revision : null
  const requestIdentity = JSON.stringify([inputText, sourceLang, targetLang, translateProfileKey, settings.defaultTargetLang, aiReadinessRevision])
  const identityRef = useRef(requestIdentity)
  const inputGuardDecision = useMemo(() => {
    if (!activeProfile || !isAutoTranslateReady(inputText)) return null
    return evaluateTranslateSend({
      provider: activeProfile.provider,
      text: inputText.trim(),
      trigger: 'auto',
      aiSendGate: host.aiSendGate,
      aiCheckedResult: readiness.result,
    })
  }, [activeProfile, inputText, host.aiSendGate, readiness.result])
  // Render-time identity also blocks stale output actions before effect cleanup runs.
  const isCurrentView = view.identity === requestIdentity
  const status: TranslateStatus = isCurrentView
    ? view.status
    : autoTranslatePaused
      ? { kind: 'settings-paused' }
      : !activeProfile
        ? { kind: 'unconfigured', reason: 'profile' }
        : !isProfileUsable(activeProfile)
          ? { kind: 'unconfigured', reason: 'credentials' }
        : activeProfile.provider === 'ai' && !readinessController.execution(host.ai, activeProfile)
          ? { kind: 'idle' }
          : inputGuardDecision && !inputGuardDecision.allowed
            ? blockedStatusForDecision(inputGuardDecision.reason)
          : isAutoTranslateReady(inputText)
            ? { kind: 'waiting' }
            : { kind: 'idle' }
  const outputText = isCurrentView ? view.outputText : ''
  const [retainedOutput, setRetainedOutput] = useState('')
  const displayedOutput = outputText
    || (status.kind === 'waiting' && inputText.trim() && retainedOutput ? retainedOutput : '')
  const isShowingStaleOutput = Boolean(displayedOutput) && status.kind !== 'success' && status.kind !== 'translating'
  const activeProvider = activeProfile?.provider
  const availableOutput = useMemo<TranslationOutput | null>(
    () => (status.kind === 'success' && outputText.trim()
      ? { view, aiRevision: activeProvider === 'ai' ? readiness.revision : undefined }
      : null),
    [status.kind, outputText, view, activeProvider, readiness.revision],
  )
  const outputRef = useRef<TranslationOutput | null>(null)
  useLayoutEffect(() => {
    hostRef.current = host
    tRef.current = t
    usageRef.current = usageByProfile
    profileRef.current = activeProfile
    identityRef.current = requestIdentity
    outputRef.current = availableOutput
  }, [host, t, usageByProfile, activeProfile, requestIdentity, availableOutput])

  const cancelCurrentRun = useCallback(() => {
    const run = runRef.current
    runRef.current = null
    outputRef.current = null
    if (!run) return
    if (run.timer !== undefined) window.clearTimeout(run.timer)
    run.controller.abort()
  }, [])

  useLayoutEffect(() => () => cancelCurrentRun(), [requestIdentity, cancelCurrentRun])

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])

  const translateCurrentText = useCallback(async (
    run: TranslationRun,
    profile: TranslateProfile,
    text: string,
    source: SourceLanguageCode,
    target: TargetLanguageCode,
    trigger: TranslateSendTrigger = 'auto',
  ) => {
    const isCurrent = () => !autoTranslatePausedRef.current && !settingsVisitRef.current && runRef.current === run && identityRef.current === run.identity && !run.controller.signal.aborted
      && (profile.provider !== 'ai' || (readinessController.getSnapshot().revision === run.aiRevision && readinessController.matches(hostRef.current.ai, profile)))
    if (!isCurrent()) return
    run.timer = undefined
    const aiSelection = profile.provider === 'ai' ? readinessController.execution(hostRef.current.ai, profile) : undefined
    if (profile.provider === 'ai' && !aiSelection) {
      runRef.current = null
      setView({ identity: run.identity, outputText: '', status: { kind: 'idle' } })
      return
    }
    const decision = evaluateTranslateSend({
      provider: profile.provider,
      text,
      trigger,
      aiSendGate: hostRef.current.aiSendGate,
      aiCheckedResult: readinessController.getSnapshot().result,
    })
    if (!decision.allowed) {
      runRef.current = null
      setView({ identity: run.identity, outputText: '', status: blockedStatusForDecision(decision.reason) })
      return
    }
    const month = currentUsageMonth()
    const normalizedProfile = resetUsageMonth(profile, month)
    const effectiveTarget = target === 'smart' ? resolveSmartTargetLang(text) : target
    const billedChars = estimateBilledChars(text)
    const currentUsed = usageRef.current.get(profile.id) ?? normalizedProfile.usedChars
    const monthlyLimit = Number(normalizedProfile.monthlyLimitChars) || 0
    if (monthlyLimit > 0 && currentUsed + billedChars > monthlyLimit) {
      setView({ identity: run.identity, outputText: '', status: { kind: 'quota-exceeded', usedChars: currentUsed, limitChars: monthlyLimit } })
      runRef.current = null
      return
    }

    const cacheKey = JSON.stringify([profileExecutionKey(profile), source, effectiveTarget, text])
    const sensitive = hasSensitiveTranslateContent(text)
    // The host can change an inherited AI provider/model without a plugin settings update.
    const cached = profile.provider === 'ai' || sensitive ? undefined : cacheRef.current.get(cacheKey)
    if (cached) {
      setRetainedOutput(cached.text)
      setView({ identity: run.identity, outputText: cached.text, status: { kind: 'success', translatedAt: Date.now() } })
      runRef.current = null
      return
    }
    // The readiness line discloses the target; secret-shaped text is blocked.
    if (decision.requireAiGate) {
      const gate = hostRef.current.aiSendGate
      if (!gate) {
        runRef.current = null
        setView({ identity: run.identity, outputText: '', status: blockedStatusForDecision('ai-gate-missing') })
        return
      }
      let approved: Awaited<ReturnType<typeof gate.request>>
      try {
        approved = await gate.request({ commandId: 'translate', label: tRef.current('surface.title'), text, selection: decision.selection })
      } catch {
        if (isCurrent()) {
          runRef.current = null
          setView({ identity: run.identity, outputText: '', status: { kind: 'stopped' } })
        }
        return
      }
      if (!isCurrent()) return
      if (!approved) {
        runRef.current = null
        setView({ identity: run.identity, outputText: '', status: { kind: 'stopped' } })
        return
      }
    }

    let preview = ''
    setView({ identity: run.identity, outputText: '', status: { kind: 'translating', requestId: run.id } })
    try {
      const result = await translateText({ text, sourceLang: source, targetLang: effectiveTarget }, normalizedProfile, hostRef.current.network, hostRef.current.ai, {
        signal: run.controller.signal,
        aiSelection,
        onText: (text) => {
          if (!isCurrent()) return
          preview = text
          setView({ identity: run.identity, outputText: text, status: { kind: 'translating', requestId: run.id } })
        },
      })
      if (!isCurrent()) return
      if (profile.provider !== 'ai' && !sensitive) {
        if (cacheRef.current.size >= 200) {
          const oldest = cacheRef.current.keys().next().value
          if (oldest !== undefined) cacheRef.current.delete(oldest)
        }
        cacheRef.current.set(cacheKey, { text: result.text, billedChars: result.billedChars })
      }
      setRetainedOutput(result.text)
      setView({ identity: run.identity, outputText: result.text, status: { kind: 'success', translatedAt: Date.now() } })
      setUsageByProfile((current) => {
        const next = new Map(current)
        next.set(profile.id, (next.get(profile.id) ?? normalizedProfile.usedChars) + result.billedChars)
        void hostRef.current.storage.kv.set('usage.currentMonth', Object.fromEntries(next)).catch(() => {})
        return next
      })
    } catch (error) {
      if (!isCurrent()) return
      const nextStatus: TranslateStatus = error instanceof Error && error.name === 'AbortError'
        ? { kind: 'stopped' }
        : {
          kind: 'error',
          message: error instanceof Error ? error.message : '',
          detail: error instanceof TranslateError ? error.detail : undefined,
          messageKey: error instanceof AiGlossaryValidationError ? 'ai.glossary.invalidSaved'
            : error instanceof AiTranslationError ? `error.ai.${error.code}`
              : error instanceof TranslateError ? `error.translate.${error.code}`
                : error instanceof Error ? undefined : 'error.unknown',
        }
      setView({ identity: run.identity, outputText: preview, status: nextStatus })
    } finally {
      if (runRef.current === run) runRef.current = null
    }
  }, [readinessController])

  useEffect(() => {
    const trimmed = inputText.trim()
    cancelCurrentRun()
    const profile = profileRef.current

    if (autoTranslatePausedRef.current || settingsVisitRef.current) {
      setView({ identity: requestIdentity, outputText: '', status: { kind: 'settings-paused' } })
      return
    }

    if (!profile || !isAutoTranslateReady(trimmed)) {
      setRetainedOutput('')
      setView({ identity: requestIdentity, outputText: '', status: profile ? { kind: 'idle' } : { kind: 'unconfigured', reason: 'profile' } })
      return
    }

    if (!isProfileUsable(profile)) {
      setView({ identity: requestIdentity, outputText: '', status: { kind: 'unconfigured', reason: 'credentials' } })
      return
    }

    if (profile.provider === 'ai' && (readinessController.getSnapshot().revision !== aiReadinessRevision || !readinessController.execution(hostRef.current.ai, profile))) {
      setView({ identity: requestIdentity, outputText: '', status: { kind: 'idle' } })
      return
    }

    const decision = evaluateTranslateSend({
      provider: profile.provider,
      text: trimmed,
      trigger: 'auto',
      aiSendGate: hostRef.current.aiSendGate,
      aiCheckedResult: readinessController.getSnapshot().result,
    })
    if (!decision.allowed) {
      setRetainedOutput('')
      setView({ identity: requestIdentity, outputText: '', status: blockedStatusForDecision(decision.reason) })
      return
    }

    const run: TranslationRun = { id: ++requestIdRef.current, identity: requestIdentity, controller: new AbortController(), aiRevision: aiReadinessRevision ?? readinessController.getSnapshot().revision }
    runRef.current = run
    setView({ identity: requestIdentity, outputText: '', status: { kind: 'waiting', dueAt: Date.now() + AUTO_TRANSLATE_DEBOUNCE_MS } })
    run.timer = window.setTimeout(() => {
      void translateCurrentText(run, profile, trimmed, sourceLang, targetLang, 'auto')
    }, AUTO_TRANSLATE_DEBOUNCE_MS)
    return cancelCurrentRun
  }, [requestIdentity, inputText, sourceLang, targetLang, host.aiSendGate, translateCurrentText, cancelCurrentRun, readinessController, aiReadinessRevision])

  const stopTranslation = () => {
    cancelCurrentRun()
    setView((current) => ({ identity: requestIdentity, outputText: current.identity === requestIdentity ? current.outputText : '', status: { kind: 'stopped' } }))
  }

  const startManualTranslation = (trigger: 'manual' | 'manual-secret-confirmed') => {
    if (settingsVisitRef.current || identityRef.current !== requestIdentity) return
    if (activeProfile?.provider === 'ai' && readinessController.getSnapshot().revision !== readiness.revision) return
    cancelCurrentRun()
    if (!activeProfile || !isProfileUsable(activeProfile) || !isAutoTranslateReady(inputText)) return
    if (activeProfile.provider === 'ai' && !readinessController.execution(hostRef.current.ai, activeProfile)) return
    setPaused(false)
    const run: TranslationRun = { id: ++requestIdRef.current, identity: requestIdentity, controller: new AbortController(), aiRevision: readiness.revision }
    runRef.current = run
    void translateCurrentText(run, activeProfile, inputText.trim(), sourceLang, targetLang, trigger)
  }

  const retryTranslation = () => startManualTranslation('manual')

  const sendSensitiveAnyway = () => {
    if (activeProfile?.provider === 'ai') return
    startManualTranslation('manual-secret-confirmed')
  }

  const openSettings = () => {
    setPaused(true)
    cancelCurrentRun()
    setView({ identity: requestIdentity, outputText: '', status: { kind: 'settings-paused' } })
    host.openSettings({ preserveSurface: true })
  }

  const openAiSettings = async () => {
    const open = hostRef.current.openAppSettings
    if (!open || settingsVisitRef.current || !mountedRef.current) return
    const visit = {}
    settingsVisitRef.current = visit
    setPaused(true)
    cancelCurrentRun()
    setAppSettingsOpen(true)
    setView({ identity: identityRef.current, outputText: '', status: { kind: 'settings-paused' } })
    try {
      await open({ section: 'ai' })
      if (!mountedRef.current || settingsVisitRef.current !== visit) return
      settingsVisitRef.current = null
      setAppSettingsOpen(false)
      // Returning only checks metadata. A new account/default must not receive
      // the retained text until Retry or a real input/selection edit.
      await readinessController.refresh(true)
    } catch (error) {
      if (mountedRef.current && settingsVisitRef.current === visit && !(error instanceof Error && error.name === 'AbortError')) {
        hostRef.current.showMessage(t('ai.settingsOpenFailed'), 'error')
      }
    } finally {
      if (mountedRef.current && settingsVisitRef.current === visit) {
        settingsVisitRef.current = null
        setAppSettingsOpen(false)
      }
    }
  }

  const beginInputEdit = () => {
    if (settingsVisitRef.current) return false
    setPaused(false)
    cancelCurrentRun()
    return true
  }

  const aiExecutable = activeProfile?.provider !== 'ai' || Boolean(readinessController.execution(host.ai, activeProfile))
  const canRetry = !appSettingsOpen && aiExecutable
  const showAiReadinessNotice = activeProfile?.provider === 'ai'
    && readiness.status !== 'checking'
    && readiness.status !== 'ready'
    && !aiExecutable

  const activeUsedChars = activeProfile ? (usageByProfile.get(activeProfile.id) ?? activeProfile.usedChars) : 0
  const monthlyLimit = activeProfile?.monthlyLimitChars ?? 0
  const inputChars = estimateBilledChars(inputText)
  const resolvedTarget = targetLang === 'smart' ? resolveSmartTargetLang(inputText) : targetLang
  const glossary = activeProfile?.provider === 'ai' ? validateAiGlossary(activeProfile.aiGlossary) : undefined
  const isOutputActionReady = isCurrentTranslationOutput(availableOutput, availableOutput, requestIdentity, readinessController.getSnapshot().revision)
  const aiReadySummary = activeProfile?.provider === 'ai' && readiness.status === 'ready'
    ? [...new Set([readiness.result?.providerName || readiness.result?.providerId, readiness.result?.agentName || readiness.result?.agentId].filter(Boolean))].join(' · ')
    : ''

  const handleClearInput = () => {
    if (!beginInputEdit()) return
    setRetainedOutput('')
    setInputText('')
    inputRef.current?.focus()
  }

  const handleBackTranslate = () => {
    if (!outputText.trim() || !beginInputEdit()) return
    const nextSource: SourceLanguageCode = resolvedTarget
    const nextTarget: TargetLanguageCode = sourceLang === 'auto'
      ? (resolvedTarget === 'zh' ? 'en' : 'zh')
      : sourceLang
    setSourceLangOverride({ scope: langScopeKey, value: nextSource })
    setTargetLangOverride({ scope: langScopeKey, value: nextTarget })
    setRetainedOutput('')
    setInputText(outputText)
    inputRef.current?.focus()
  }

  return (
    <section className="translate-surface" aria-label={t('surface.title')}>
      <SurfaceHeaderActions>
        <span className="translate-lang-pair">
          <ValueChip hideLabel tabToOpen label={t('control.source')} value={sourceLang} options={sourceOptions} onChange={value => { if (value !== sourceLang && beginInputEdit()) setSourceLangOverride({ scope: langScopeKey, value: value as SourceLanguageCode }) }} />
          <Button
            type="button"
            variant="ghost"
            className="translate-swap-btn"
            disabled={sourceLang === 'auto'}
            aria-label={t('action.swap')}
            title={t('action.swap')}
            onClick={() => {
              if (sourceLang === 'auto' || !beginInputEdit()) return
              const prevSource = sourceLang as TargetLanguageCode
              const nextSource: SourceLanguageCode = targetLang === 'smart'
                ? (inputText.trim() && resolvedTarget !== sourceLang ? resolvedTarget : (sourceLang === 'zh' ? 'en' : 'zh'))
                : targetLang
              setSourceLangOverride({ scope: langScopeKey, value: nextSource })
              setTargetLangOverride({ scope: langScopeKey, value: prevSource })
            }}
          >
            <ArrowLeftRight size={13} aria-hidden="true" />
          </Button>
          <ValueChip hideLabel tabToOpen label={t('control.target')} value={targetLang} options={targetOptions} onChange={value => { if (value !== targetLang && beginInputEdit()) setTargetLangOverride({ scope: langScopeKey, value: value as TargetLanguageCode }) }} />
        </span>
        <ValueChip hideLabel tabToOpen label={t('control.profile')} value={activeProfile?.id ?? ''} options={profileOptions} onChange={value => { if (value !== activeProfile?.id && beginInputEdit()) setProfileId(String(value)) }} />
      </SurfaceHeaderActions>
      <SurfaceError>{status.kind === 'error' || status.kind === 'quota-exceeded' ? statusLabel(status, t) : ''}</SurfaceError>
      <SurfaceStatus>
        <span>
          {statusLabel(status, t)} · {t('meta.characters', { count: inputChars })}
          {aiReadySummary ? ` · ${aiReadySummary}` : ''}
          {(activeProfile?.provider !== 'ai' || monthlyLimit > 0) ? ` · ${formatLimit(activeUsedChars)} / ${formatLimit(monthlyLimit)}` : ''}
        </span>
      </SurfaceStatus>
      <ActionBar>
        {(status.kind === 'waiting' || status.kind === 'translating') && (
          <Button type="button" variant="ghost" className="translate-stop-btn" onClick={stopTranslation}>{t('action.stop')}</Button>
        )}
        {['stopped', 'settings-paused', 'error'].includes(status.kind) && isAutoTranslateReady(inputText) && (
          <Button type="button" variant="ghost" disabled={!canRetry} onClick={retryTranslation}>{t('action.retry')}</Button>
        )}
        {host.OutputActions && <host.OutputActions text={() => isCurrentTranslationOutput(availableOutput, outputRef.current, identityRef.current, readinessController.getSnapshot().revision) ? availableOutput.view.outputText : null}
        disabled={!isOutputActionReady}
        more={[
          { id: 'settings', label: t('action.translationSettings'), run: openSettings },
          ...(activeProfile?.provider === 'ai' && host.openAppSettings
            ? [{ id: 'ai-settings', label: t('action.appAiSettings'), run: () => { void openAiSettings() } }]
            : []),
          ...((status.kind === 'waiting' || status.kind === 'translating') ? [{ id: 'stop', label: t('action.stop'), run: stopTranslation }] : []),
          ...(['stopped','settings-paused','error'].includes(status.kind) ? [{ id: 'retry', label: t('action.retry'), disabled: !canRetry, run: retryTranslation }] : []),
        ]} />}
      </ActionBar>

      {showAiReadinessNotice && (
        <AiReadinessNotice readiness={readiness} t={t} onRefresh={() => { cancelCurrentRun(); void readinessController.refresh(true) }} onSettings={openSettings} onAppSettings={host.openAppSettings ? () => { void openAiSettings() } : undefined} />
      )}
      {glossary && !glossary.ok && (
        <p className="translate-glossary-notice" role="status">{t('ai.glossary.invalidSaved')}</p>
      )}
      {status.kind === 'secret-blocked' && activeProfile && (
        <div className="translate-secret-notice" role="alert">
          <div className="translate-secret-notice__text">
            {t(activeProfile.provider === 'ai' ? 'secret.aiBlockedNotice' : 'secret.cloudBlockedNotice')}
          </div>
          {activeProfile.provider !== 'ai' && (
            <div className="translate-secret-notice__actions">
              <Button type="button" onClick={sendSensitiveAnyway} disabled={!canRetry}>
                {t('action.sendAnyway')}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="translate-surface__body">
        <div className="translate-pane translate-pane--source">
          <div className="translate-pane__eyebrow">
            <span>{t('pane.original')}</span>
            <span className="detected">· {optionLabel(sourceOptions, sourceLang)}</span>
            {inputText.length > 0 && (
              <button
                type="button"
                className="translate-pane-action"
                onClick={handleClearInput}
                aria-label={t('action.clear')}
                title={t('action.clear')}
              >
                <X size={12} aria-hidden="true" />
                <span>{t('action.clear')}</span>
              </button>
            )}
          </div>
          <TextArea
            ref={inputRef}
            variant="editor"
            className="translate-input"
            data-plugin-surface-autofocus="sticky"
            value={inputText}
            onChange={(event) => {
              if (event.target.value === inputText) return
              if (!beginInputEdit()) return
              setInputText(event.target.value)
            }}
            placeholder={t('input.placeholder')}
            spellCheck={false}
          />
        </div>
        <div className="translate-pane translate-pane--target">
          <div className="translate-pane__eyebrow">
            <span>{t('pane.translation')}</span>
            <span className="detected">· {optionLabel(targetOptions, resolvedTarget)}</span>
            {outputText && status.kind !== 'success' && status.kind !== 'translating' && <span className="detected">· {t('pane.incomplete')}</span>}
            {status.kind === 'success' && outputText.trim().length > 0 && (
              <button
                type="button"
                className="translate-pane-action"
                onClick={handleBackTranslate}
                aria-label={t('action.backTranslate')}
                title={t('action.backTranslate')}
              >
                <Repeat2 size={12} aria-hidden="true" />
                <span>{t('action.backTranslate')}</span>
              </button>
            )}
          </div>
          <TextArea
            variant="editor"
            className={`translate-output ${isShowingStaleOutput ? 'is-stale' : ''}`}
            value={displayedOutput}
            placeholder={status.kind === 'waiting' || status.kind === 'translating' ? '…' : t('output.placeholder')}
            aria-label={t('pane.translation')}
            aria-live="polite"
            aria-busy={status.kind === 'translating'}
            readOnly
            spellCheck={false}
          />
        </div>
      </div>

    </section>
  )
}
