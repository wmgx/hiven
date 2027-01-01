import type { useT } from '../../i18n'
import { redactSecretText } from '../../workspace/ai/openaiCompatibleProvider'
import type { AiProviderDescriptor } from '../../workspace/ai/types'

export type ProfilePreset = {
  id: string
  name: string
  baseUrl: string
  models: string
}

export const OPENAI_PROFILE_PRESETS: ProfilePreset[] = [
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: '' },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: 'deepseek-chat, deepseek-reasoner' },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', models: '' },
  { id: 'xai', name: 'xAI', baseUrl: 'https://api.x.ai/v1', models: '' },
]

export type ProfileDraft = {
  id?: string
  presetId?: string
  name: string
  baseUrl: string
  apiKey: string
  clearApiKey: boolean
  hasExistingKey: boolean
  modelsText: string
}

export function emptyDraft(preset?: ProfilePreset): ProfileDraft {
  return {
    presetId: preset?.id ?? 'custom',
    name: preset?.name ?? '',
    baseUrl: preset?.baseUrl ?? '',
    apiKey: '',
    clearApiKey: false,
    hasExistingKey: false,
    modelsText: preset?.models ?? '',
  }
}

export function parseModelsInput(text: string): string[] {
  return [...new Set(
    text
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  )]
}

export function formatEndpointDisplay(baseUrl: string): string {
  return baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}

export function describeStatusReason(
  reason: AiProviderDescriptor['statusReason'] | null | undefined,
  message: string | null | undefined,
  t: ReturnType<typeof useT>,
  extraSecret?: string,
): string {
  if (reason === 'api_key_missing') return t('aiProfileStatusApiKeyMissing')
  if (reason === 'auth_failed') return t('aiProfileStatusAuthFailed')
  if (reason === 'models_empty') return t('aiProfileStatusModelsEmpty')
  if (reason === 'metadata_timeout') return t('aiProfileStatusTimeout')
  if (reason === 'service_unreachable') return t('aiProfileStatusUnreachable')
  if (reason === 'desktop_required') return t('aiDesktopRequired')
  const safeMessage = message ? redactSecretText(message, extraSecret) : ''
  return safeMessage || t('aiProfileStatusUnavailable')
}

export function describeStatusBadge(
  descriptor: AiProviderDescriptor | undefined,
  t: ReturnType<typeof useT>,
): { tone: 'ready' | 'warning' | 'error' | 'muted'; label: string } {
  if (!descriptor) return { tone: 'muted', label: t('aiSelectionLoading') }
  if (descriptor.status === 'ready') {
    return { tone: 'ready', label: t('aiProfileModelsBadge', { count: descriptor.agents.length }) }
  }
  if (descriptor.statusReason === 'api_key_missing' || (descriptor.status === 'configuration_required' && !descriptor.statusReason)) {
    return { tone: 'warning', label: t('aiProfileStatusApiKeyMissing') }
  }
  if (descriptor.statusReason === 'auth_failed') {
    return { tone: 'error', label: t('aiProfileStatusAuthFailed') }
  }
  return { tone: 'warning', label: t('aiSelectionUnavailable') }
}
