import { Button } from '@hiven/plugin-ui'
import type { AiReadinessReason, AiReadinessSnapshot } from './readiness'

const RETRY_REASONS = new Set<AiReadinessReason>([
  'metadata_unavailable',
  'metadata_timeout',
  'configuration_changed',
  'legacy_host',
])

const PROFILE_SELECTION_REASONS = new Set<AiReadinessReason>([
  'selection_required',
  'agent_unknown',
  'capability_unavailable',
  'input_unavailable',
  'model_catalog_unknown',
  'model_catalog_incomplete',
  'model_catalog_fallback',
])

export function AiReadinessNotice({ readiness, t, onRefresh, onSettings, onAppSettings }: {
  readiness: AiReadinessSnapshot
  t: (key: string) => string
  onRefresh: () => void
  onSettings?: () => void
  onAppSettings?: () => void
}) {
  if (readiness.status === 'checking' || readiness.status === 'ready') return null

  const reason = readiness.reason
  const message = t(`ai.readiness.${reason}`)
  const showRetry = RETRY_REASONS.has(reason) || (!onSettings && !onAppSettings)
  const preferProfileSettings = PROFILE_SELECTION_REASONS.has(reason)

  return (
    <div className="translate-ai-readiness" role="status" aria-live="polite" data-state={readiness.status}>
      <span className="translate-ai-readiness__text">{message}</span>
      <div className="translate-ai-readiness__actions">
        {showRetry ? (
          <Button type="button" variant="ghost" onClick={onRefresh}>{t('ai.recheck')}</Button>
        ) : preferProfileSettings && onSettings ? (
          <Button type="button" variant="ghost" onClick={onSettings}>{t('action.translationSettings')}</Button>
        ) : onAppSettings ? (
          <Button type="button" variant="ghost" onClick={onAppSettings}>{t('action.appAiSettings')}</Button>
        ) : onSettings ? (
          <Button type="button" variant="ghost" onClick={onSettings}>{t('action.translationSettings')}</Button>
        ) : null}
      </div>
    </div>
  )
}
