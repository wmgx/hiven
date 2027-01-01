import { AiTextStreamError, getPluginHostSdk, runAiTextStream, type PluginAiApi, type PluginNetworkApi } from '@hiven/plugin'
import type { LanguageCode, SourceLanguageCode, TranslateProfile } from '../settings/model'
import { translateWithTencent } from './tencent'
import type { AiTranslationSelection } from '../ai/readiness'
import { buildAiTranslationPrompt } from '../ai/prompt'
import { parseProviderJson, TranslateError } from './errors'

export type TranslateRequest = {
  text: string
  sourceLang: SourceLanguageCode
  targetLang: LanguageCode
}

export type TranslateResult = {
  text: string
  billedChars: number
  providerRequestId?: string
}

export type TranslateExecutionOptions = {
  signal?: AbortSignal
  /** The concrete provider/model shown by the metadata preflight. */
  aiSelection?: AiTranslationSelection
  /** The accumulated, unfinished translation. Only the resolved result is complete. */
  onText?: (text: string) => void
}

export type AiTranslationErrorCode =
  | 'incomplete'
  | 'empty'
  | 'selection'
  | 'binding'
  | 'protocol'
  | 'timeout'
  | 'maxLength'

export class AiTranslationError extends Error {
  readonly code: AiTranslationErrorCode

  constructor(code: AiTranslationErrorCode, message?: string) {
    super(
      message ??
        (code === 'selection'
          ? 'Choose an explicit AI provider and model'
          : code === 'incomplete'
            ? 'AI translation ended without completion'
            : code === 'empty'
              ? 'AI returned an empty translation'
              : `AI translation failed (${code})`),
    )
    this.name = 'AiTranslationError'
    this.code = code
  }
}

function translationAborted(): Error {
  const error = new Error('AI translation cancelled')
  error.name = 'AbortError'
  return error
}

type BaiduResponse = {
  trans_result?: Array<{ src: string; dst: string }>
  error_code?: string | number
  error_msg?: string
}

/** Baidu returns 52000 / 0 / omitted on success; any other error_code is a failure. */
const BAIDU_SUCCESS_CODES = new Set(['', '0', '52000'])

export function baiduFailureMessage(status: number, data: BaiduResponse): string | null {
  const code = data.error_code == null ? '' : String(data.error_code)
  const httpFailed = status < 200 || status >= 300
  const codeFailed = code !== '' && !BAIDU_SUCCESS_CODES.has(code)
  if (!httpFailed && !codeFailed) return null
  const detail = data.error_msg || `Baidu translate failed (${status})`
  return codeFailed ? `${detail} (${code})` : detail
}

type DeepLResponse = {
  translations?: Array<{ text: string }>
  message?: string
}

const BAIDU_LANG: Record<SourceLanguageCode | LanguageCode, string> = {
  auto: 'auto',
  zh: 'zh',
  en: 'en',
  ja: 'jp',
  ko: 'kor',
  fr: 'fra',
  de: 'de',
  es: 'spa',
}

const DEEPL_TARGET_LANG: Record<LanguageCode, string> = {
  zh: 'ZH',
  en: 'EN-US',
  ja: 'JA',
  ko: 'KO',
  fr: 'FR',
  de: 'DE',
  es: 'ES',
}

const DEEPL_SOURCE_LANG: Partial<Record<SourceLanguageCode, string>> = {
  zh: 'ZH',
  en: 'EN',
  ja: 'JA',
  ko: 'KO',
  fr: 'FR',
  de: 'DE',
  es: 'ES',
}

export function resolveSmartTargetLang(text: string): LanguageCode {
  const compact = text.replace(/\s+/g, '')
  if (!compact) return 'zh'
  const chinese = compact.match(/[\u3400-\u9fff]/g)?.length ?? 0
  return chinese / compact.length >= 0.22 ? 'en' : 'zh'
}

export function estimateBilledChars(text: string): number {
  return Array.from(text).length
}

export function isAutoTranslateReady(text: string): boolean {
  return estimateBilledChars(text.trim()) > 0
}

async function translateWithBaidu(
  req: TranslateRequest,
  profile: TranslateProfile,
  network: PluginNetworkApi,
  options: TranslateExecutionOptions = {},
): Promise<TranslateResult> {
  if (options.signal?.aborted) throw translationAborted()
  if (!profile.appId || !profile.secret) {
    throw new TranslateError('credentials')
  }
  const salt = String(Date.now())
  const sign = getPluginHostSdk().kits.hash.md5Text(`${profile.appId}${req.text}${salt}${profile.secret}`)
  const body = new URLSearchParams({
    q: req.text,
    from: BAIDU_LANG[req.sourceLang],
    to: BAIDU_LANG[req.targetLang],
    appid: profile.appId,
    salt,
    sign,
  })
  const response = await network.request({
    url: profile.endpoint || 'https://fanyi-api.baidu.com/api/trans/vip/translate',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
  if (options.signal?.aborted) throw translationAborted()
  const data = parseProviderJson<BaiduResponse>(response.body, response.status)
  const failure = baiduFailureMessage(response.status, data)
  if (failure) throw new TranslateError('http', failure)
  const text = data.trans_result?.map((item) => item.dst).join('\n') ?? ''
  if (!text) throw new TranslateError('empty')
  return { text, billedChars: estimateBilledChars(req.text), providerRequestId: salt }
}

async function translateWithDeepL(
  req: TranslateRequest,
  profile: TranslateProfile,
  network: PluginNetworkApi,
  options: TranslateExecutionOptions = {},
): Promise<TranslateResult> {
  if (options.signal?.aborted) throw translationAborted()
  if (!profile.authKey) {
    throw new TranslateError('credentials')
  }
  const body = new URLSearchParams({
    text: req.text,
    target_lang: DEEPL_TARGET_LANG[req.targetLang],
  })
  const sourceLang = req.sourceLang === 'auto' ? undefined : DEEPL_SOURCE_LANG[req.sourceLang]
  if (sourceLang) body.set('source_lang', sourceLang)
  const response = await network.request({
    url: profile.endpoint || 'https://api-free.deepl.com/v2/translate',
    method: 'POST',
    headers: {
      Authorization: `DeepL-Auth-Key ${profile.authKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  })
  if (options.signal?.aborted) throw translationAborted()
  const data = parseProviderJson<DeepLResponse>(response.body, response.status)
  if (response.status < 200 || response.status >= 300) {
    throw new TranslateError('http', data.message || `DeepL translate failed (${response.status})`)
  }
  const text = data.translations?.map((item) => item.text).join('\n') ?? ''
  if (!text) throw new TranslateError('empty')
  return { text, billedChars: estimateBilledChars(req.text) }
}

export async function translateWithAi(req: TranslateRequest, profile: TranslateProfile, ai: PluginAiApi, options: TranslateExecutionOptions = {}): Promise<TranslateResult> {
  if (options.signal?.aborted) throw translationAborted()
  const selection = options.aiSelection ?? { providerId: profile.aiProviderId, agentId: profile.aiAgentId, effort: profile.aiEffort === 'inherit' ? undefined : profile.aiEffort }
  if (!selection.providerId || !selection.agentId) throw new AiTranslationError('selection')
  const prompt = buildAiTranslationPrompt(req, profile.aiGlossary)
  try {
    const text = await runAiTextStream({
      ai,
      request: {
        providerId: selection.providerId,
        agentId: selection.agentId,
        effort: selection.effort,
        input: [{ type: 'text', text: prompt }],
        capabilities: ['text.generate'],
      },
      signal: options.signal,
      onDelta: options.onText,
    })
    return { text, billedChars: estimateBilledChars(req.text) }
  } catch (error) {
    if (error instanceof AiTextStreamError) {
      if (error.code === 'cancelled') throw translationAborted()
      if (
        error.code === 'incomplete' ||
        error.code === 'empty' ||
        error.code === 'binding' ||
        error.code === 'protocol' ||
        error.code === 'timeout' ||
        error.code === 'maxLength'
      ) {
        throw new AiTranslationError(error.code, error.message)
      }
      throw new Error(error.message, { cause: error })
    }
    throw error
  }
}

export async function translateText(req: TranslateRequest, profile: TranslateProfile, network: PluginNetworkApi, ai: PluginAiApi, options: TranslateExecutionOptions = {}): Promise<TranslateResult> {
  switch (profile.provider) {
    case 'ai':
      return translateWithAi(req, profile, ai, options)
    case 'baidu':
      return translateWithBaidu(req, profile, network, options)
    case 'deepl':
      return translateWithDeepL(req, profile, network, options)
    case 'tencent':
      return translateWithTencent(req, profile, network, undefined, options)
    default:
      throw new Error(`Unsupported translate provider: ${String(profile.provider)}`)
  }
}
