import { getPluginHostSdk, type AiPreflightResult, type PluginAiSendGate } from '@hiven/plugin'
import type { TranslateProvider } from '../settings/model'

export type TranslateSendTrigger = 'auto' | 'manual' | 'manual-secret-confirmed'

export type TranslateSendGuardDecision =
  | { allowed: true; requireAiGate: false }
  | { allowed: true; requireAiGate: true; selection: AiPreflightResult }
  | { allowed: false; reason: 'secret-blocked' | 'ai-gate-missing' }

export type SensitiveContentDetector = (text: string) => ReadonlyArray<{ kind: string }>

const defaultSensitiveDetector: SensitiveContentDetector = (text) => {
  const detect = getPluginHostSdk()?.kits?.content?.detectContent
  // Fail closed if the host content kit is unavailable.
  if (typeof detect !== 'function') return [{ kind: 'secret-like' }]
  return detect(text)
}

export function hasSensitiveTranslateContent(
  text: string,
  detect: SensitiveContentDetector = defaultSensitiveDetector,
): boolean {
  if (!text.trim()) return false
  return detect(text).some(({ kind }) => kind === 'secret' || kind === 'secret-like' || kind === 'jwt')
}

export function evaluateTranslateSend(params: {
  provider: TranslateProvider
  text: string
  trigger: TranslateSendTrigger
  aiSendGate?: PluginAiSendGate
  aiCheckedResult?: AiPreflightResult
  detect?: SensitiveContentDetector
}): TranslateSendGuardDecision {
  const sensitive = hasSensitiveTranslateContent(params.text, params.detect)

  if (params.provider === 'ai') {
    if (!params.aiSendGate) {
      return { allowed: false, reason: 'ai-gate-missing' }
    }
    if (sensitive) {
      return { allowed: false, reason: 'secret-blocked' }
    }
    if (params.aiCheckedResult?.status === 'ready') {
      return { allowed: true, requireAiGate: true, selection: params.aiCheckedResult }
    }
    return { allowed: true, requireAiGate: false }
  }

  if (sensitive && params.trigger !== 'manual-secret-confirmed') {
    return { allowed: false, reason: 'secret-blocked' }
  }

  return { allowed: true, requireAiGate: false }
}
