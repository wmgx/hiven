import { Channel, invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { translate } from '../../i18n'
import { useAppStore } from '../../store'
import { hasTauriBridge } from '../../utils/runtimeEnv'
import type {
  AiAgent,
  AiEvent,
  AiOpenAiProfileInput,
  AiOpenAiProfileSummary,
  AiOpenAiProfileTestInput,
  AiOpenAiProfileTestResult,
  AiProviderAdapter,
  AiProviderDescriptor,
  AiProviderRequest,
  AiUsageMetric,
} from './types'

type OpenAiDescribeResult = {
  status: 'ready' | 'configuration_required' | 'unavailable'
  statusReason?: AiProviderDescriptor['statusReason'] | null
  statusMessage?: string | null
  modelCatalog: AiProviderDescriptor['modelCatalog']
  models: Array<{ id: string }>
  hasApiKey: boolean
}

const activeRuns = new Map<string, () => Promise<void>>()

function isTauri(): boolean {
  return hasTauriBridge()
}

function aiText(key: string): string {
  return translate(useAppStore.getState().locale, 'settings', key)
}

export function redactSecretText(text: string, extraSecret?: string): string {
  let out = text
  const trimmed = extraSecret?.trim()
  if (trimmed && trimmed.length >= 4) {
    out = out.split(trimmed).join('[REDACTED]')
  }
  return out
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{4,}/gi, '$1[REDACTED]')
    .replace(/(?<![A-Za-z0-9._-])(?:sk|rk|pk|sess|key)-[A-Za-z0-9._-]{4,}/gi, '[REDACTED]')
}

export function mapOpenAiAgent(modelId: string): AiAgent {
  return {
    id: modelId,
    name: modelId,
    capabilities: ['text.generate', 'image.understand'],
    inputModalities: ['text', 'image'],
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: undefined,
  }
}

export function mapOpenAiStreamEvent(raw: unknown, runId: string): AiEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const event = raw as Record<string, unknown>
  if ((event.type === 'text.delta' || event.type === 'reasoning.delta') && typeof event.delta === 'string') {
    return { type: event.type, runId, delta: event.delta }
  }
  if (event.type === 'completed' && (event.status === 'completed' || event.status === 'cancelled')) {
    return { type: 'completed', runId, status: event.status }
  }
  if (event.type === 'error') {
    const rawMsg = typeof event.message === 'string' && event.message ? event.message : aiText('aiProviderUnavailable')
    return {
      type: 'error',
      runId,
      code: typeof event.code === 'string' ? event.code : 'openai_error',
      message: redactSecretText(rawMsg),
    }
  }
  if (event.type === 'usage.updated' && Array.isArray(event.metrics)) {
    const metrics = event.metrics.filter((value): value is AiUsageMetric => {
      if (!value || typeof value !== 'object') return false
      const metric = value as AiUsageMetric
      return typeof metric.kind === 'string'
        && typeof metric.amount === 'number'
        && Number.isFinite(metric.amount)
        && metric.amount >= 0
        && metric.unit === 'token'
    })
    if (metrics.length) {
      return { type: 'usage.updated', runId, metrics: metrics.map(({ kind, amount, unit }) => ({ kind, amount, unit })) }
    }
  }
  return undefined
}

function streamOpenAiProfile(profileId: string, request: AiProviderRequest): AsyncIterable<AiEvent> {
  return {
    [Symbol.asyncIterator]() {
      const queue: AiEvent[] = []
      let wake: (() => void) | undefined
      let closed = false
      let started = false
      let terminal: 'completed' | 'cancelled' | 'failed' | undefined
      let terminalDelivered = false
      let cancellation: Promise<void> | undefined
      let channel: Channel<unknown> | undefined
      const notify = () => { wake?.(); wake = undefined }
      const cancelNative = () => {
        if (!started) return Promise.resolve()
        cancellation ??= invoke('ai_openai_cancel', { runId: request.runId }).then(() => undefined, () => undefined)
        return cancellation
      }
      const push = (event: AiEvent) => {
        if (closed || terminal) return
        if (event.type === 'completed') terminal = event.status
        else if (event.type === 'error') terminal = 'failed'
        queue.push(event)
        notify()
      }
      const cancel = () => {
        if (closed || terminalDelivered) return Promise.resolve()
        queue.length = 0
        terminal = 'cancelled'
        queue.push({ type: 'completed', runId: request.runId, status: 'cancelled' })
        detach()
        notify()
        return cancelNative()
      }
      const abort = () => { void cancel() }
      const detach = () => {
        request.signal?.removeEventListener('abort', abort)
        if (activeRuns.get(request.runId) === cancel) activeRuns.delete(request.runId)
        if (channel) channel.onmessage = () => {}
      }
      const close = () => {
        if (!terminalDelivered) void cancel()
        closed = true
        queue.length = 0
        notify()
      }

      const iterate = async function* (): AsyncGenerator<AiEvent> {
        request.signal?.addEventListener('abort', abort, { once: true })
        activeRuns.set(request.runId, cancel)
        if (request.signal?.aborted) abort()
        try {
          if (!terminal) {
            const unsupported = request.input.find((item) => item.type !== 'text' && item.type !== 'localImage')
            if (unsupported) {
              push({
                type: 'error',
                runId: request.runId,
                code: 'input_unavailable',
                message: aiText('aiInputUnavailable'),
              })
            } else {
              yield { type: 'run.started', runId: request.runId, providerId: profileId, agentId: request.agentId }
            }
          }
          if (!terminal && !closed) {
            channel = new Channel<unknown>()
            channel.onmessage = (raw) => {
              if (closed || terminal) return
              const mapped = mapOpenAiStreamEvent(raw, request.runId)
              if (mapped) push(mapped)
            }
            started = true
            const effort = request.effort ?? null
            void invoke('ai_openai_chat_stream', {
              runId: request.runId,
              profileId,
              model: request.agentId,
              input: request.input,
              effort,
              onEvent: channel,
            }).catch((error) => {
              const message = redactSecretText(error instanceof Error ? error.message : String(error))
              push({ type: 'error', runId: request.runId, code: 'openai_error', message })
            }).finally(() => {
              if (!terminal) {
                push({
                  type: 'error',
                  runId: request.runId,
                  code: 'openai_stream_incomplete',
                  message: aiText('aiStreamIncomplete'),
                })
              }
              notify()
            })
          }
          while (!closed) {
            while (queue.length && !closed) {
              const event = queue.shift()!
              if (event.type === 'completed' || event.type === 'error') terminalDelivered = true
              yield event
            }
            if (terminal || closed) break
            await new Promise<void>((resolve) => { wake = resolve })
          }
        } catch (error) {
          if (!closed && !terminalDelivered) {
            terminal = 'failed'
            terminalDelivered = true
            push({
              type: 'error',
              runId: request.runId,
              code: 'openai_error',
              message: error instanceof Error ? error.message : String(error),
            })
            yield queue.shift()!
          }
        } finally {
          closed = true
          detach()
          if (terminal !== 'completed') void cancelNative()
        }
      }

      const iterator = iterate()
      return {
        next: () => iterator.next(),
        return: () => { close(); return iterator.return(undefined) },
        throw: (error: unknown) => { close(); return iterator.throw(error) },
      }
    },
  }
}

export function createOpenAiProfileAdapter(profile: AiOpenAiProfileSummary): AiProviderAdapter {
  return {
    id: profile.id,
    authentication: 'api_key',

    async describe() {
      const base = {
        id: profile.id,
        kind: 'openai-compatible',
        name: profile.name,
        authentication: 'api_key' as const,
        endpoint: profile.baseUrl,
      }
      if (!isTauri()) {
        return {
          ...base,
          status: 'unavailable' as const,
          statusReason: 'desktop_required' as const,
          statusMessage: aiText('aiDesktopRequired'),
          modelCatalog: 'unknown' as const,
          capabilities: [],
          agents: [],
        }
      }
      const result = await invoke<OpenAiDescribeResult>('ai_openai_describe', { profileId: profile.id })
      const agents = result.models.map((item) => mapOpenAiAgent(item.id))
      const capabilities = [...new Set(agents.flatMap((agent) => agent.capabilities))]
      return {
        ...base,
        status: result.status,
        statusReason: result.statusReason ?? undefined,
        statusMessage: result.statusMessage ? redactSecretText(result.statusMessage) : undefined,
        modelCatalog: result.modelCatalog,
        capabilities,
        agents,
      }
    },

    stream(request) {
      return streamOpenAiProfile(profile.id, request)
    },

    async cancel(runId) {
      await activeRuns.get(runId)?.()
    },
  }
}

export async function listOpenAiProfiles(): Promise<AiOpenAiProfileSummary[]> {
  if (!isTauri()) return []
  return invoke<AiOpenAiProfileSummary[]>('ai_openai_profiles_list')
}

export async function upsertOpenAiProfile(input: AiOpenAiProfileInput): Promise<AiOpenAiProfileSummary> {
  if (!isTauri()) throw new Error(aiText('aiDesktopRequired'))
  return invoke<AiOpenAiProfileSummary>('ai_openai_profile_upsert', { input })
}

export async function deleteOpenAiProfile(profileId: string): Promise<void> {
  if (!isTauri()) throw new Error(aiText('aiDesktopRequired'))
  await invoke('ai_openai_profile_delete', { profileId })
}

export async function testOpenAiProfile(input: AiOpenAiProfileTestInput): Promise<AiOpenAiProfileTestResult> {
  if (!isTauri()) throw new Error(aiText('aiDesktopRequired'))
  const result = await invoke<AiOpenAiProfileTestResult>('ai_openai_profile_test', { input })
  return {
    ...result,
    message: result.message ? redactSecretText(result.message, input.apiKey) : result.message,
  }
}

export async function subscribeOpenAiProfilesChanged(listener: () => void): Promise<() => void> {
  if (!isTauri()) return () => {}
  return listen('hiven://ai-profiles-changed', () => listener())
}
