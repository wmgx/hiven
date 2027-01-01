import type { AiRequest, PluginAiApi } from './types'

export type AiTextStreamErrorCode =
  | 'cancelled'
  | 'timeout'
  | 'binding'
  | 'protocol'
  | 'provider'
  | 'maxLength'
  | 'incomplete'
  | 'empty'

export class AiTextStreamError extends Error {
  readonly code: AiTextStreamErrorCode

  constructor(code: AiTextStreamErrorCode, detail = '') {
    super(detail || code)
    this.name = code === 'cancelled' ? 'AbortError' : 'AiTextStreamError'
    this.code = code
  }
}

export type AiTextStreamOptions = {
  ai: PluginAiApi
  request: Omit<AiRequest, 'signal'>
  signal?: AbortSignal
  timeoutMs?: number
  maxLength?: number
  /** When true, rejects any event arriving before a matching `run.started` and requires exact `runId` matching on every subsequent event. */
  requireRunStarted?: boolean
  /** When true, returns empty/whitespace text instead of throwing `empty`. */
  allowEmpty?: boolean
  /** Optional allowlist for `item.started` / `item.completed` item `type` values. */
  allowedItemTypes?: readonly string[]
  /** When true, rejects `image.completed` and `audio.delta` events with `protocol`. */
  rejectNonTextOutputs?: boolean
  /** Called with the accumulated text after each `text.delta`. */
  onDelta?: (accumulatedText: string) => void
}

function cancelRunBestEffort(ai: PluginAiApi, runId: string | undefined): void {
  if (!runId || typeof ai.cancel !== 'function') return
  void Promise.resolve(ai.cancel(runId)).catch(() => {})
}

/**
 * Canonical bounded text-streaming consumer for `PluginAiApi.stream`.
 *
 * Enforces:
 * - Single `run.started` matching the requested `providerId` / `agentId`
 * - `runId` tracking BEFORE failing on mismatch so `ai.cancel(runId)` always fires
 * - Strict `runId` consistency for subsequent events once started
 * - No spurious `ai.cancel(runId)` after terminal `completed` / `error` events
 * - Terminal `completed.status === 'completed'` check
 * - External `AbortSignal` and `timeoutMs` race (even if a provider ignores abort)
 * - Late `run.started` cancellation if events arrive after abort/timeout
 */
export async function runAiTextStream(options: AiTextStreamOptions): Promise<string> {
  const {
    ai,
    request,
    signal,
    timeoutMs,
    maxLength,
    requireRunStarted = false,
    allowEmpty = false,
    allowedItemTypes,
    rejectNonTextOutputs = false,
    onDelta,
  } = options

  if (signal?.aborted) {
    throw new AiTextStreamError('cancelled')
  }

  const controller = new AbortController()
  let activeRunId: string | undefined
  let started = false
  let terminal = false
  let stoppedReason: 'cancelled' | 'timeout' | undefined
  let rejectRace: ((error: AiTextStreamError) => void) | undefined

  const stop = (reason: 'cancelled' | 'timeout') => {
    if (stoppedReason || terminal) return
    stoppedReason = reason
    controller.abort()
    const runId = activeRunId
    activeRunId = undefined
    cancelRunBestEffort(ai, runId)
    rejectRace?.(new AiTextStreamError(reason))
  }

  const onExternalAbort = () => stop('cancelled')
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => stop('timeout'), timeoutMs)
  }

  const raceStop = new Promise<never>((_resolve, reject) => {
    rejectRace = reject
  })
  // Prevent unhandled rejection if `work()` settles before `raceStop` is awaited or vice versa.
  raceStop.catch(() => {})

  const failAndCancel = (code: AiTextStreamErrorCode, detail = '', extraRunId?: string): never => {
    controller.abort()
    const runId = activeRunId
    activeRunId = undefined
    terminal = true
    cancelRunBestEffort(ai, runId)
    if (extraRunId && extraRunId !== runId) {
      cancelRunBestEffort(ai, extraRunId)
    }
    throw new AiTextStreamError(code, detail)
  }

  const work = async (): Promise<string> => {
    let output = ''
    let completed = false

    for await (const event of ai.stream({ ...request, signal: controller.signal })) {
      if (stoppedReason) {
        if (event.type === 'run.started') {
          cancelRunBestEffort(ai, event.runId)
        }
        throw new AiTextStreamError(stoppedReason)
      }

      if (event.type === 'run.started') {
        const prevRunId = activeRunId
        if (started) {
          failAndCancel('binding', 'Duplicate run.started', event.runId)
        }
        if (event.providerId !== request.providerId || event.agentId !== request.agentId) {
          activeRunId = event.runId ?? prevRunId
          failAndCancel('binding', 'Provider/agent binding mismatch', event.runId)
        }
        started = true
        activeRunId = event.runId
        continue
      }

      if (requireRunStarted) {
        if (!started || !activeRunId || event.runId !== activeRunId) {
          failAndCancel('protocol', 'Event runId mismatch')
        }
      } else if (activeRunId && event.runId !== undefined && event.runId !== activeRunId) {
        failAndCancel('protocol', 'Event runId mismatch')
      }

      if (allowedItemTypes && (event.type === 'item.started' || event.type === 'item.completed')) {
        const kind = event.item && typeof event.item === 'object'
          ? (event.item as { type?: string }).type
          : undefined
        if (!kind || !allowedItemTypes.includes(kind)) {
          failAndCancel('protocol', `Disallowed item type: ${String(kind)}`)
        }
      }

      if (rejectNonTextOutputs && (event.type === 'image.completed' || event.type === 'audio.delta')) {
        failAndCancel('protocol', `Unexpected non-text output event: ${event.type}`)
      }

      if (event.type === 'text.delta') {
        output += event.delta
        if (typeof maxLength === 'number' && output.length > maxLength) {
          failAndCancel('maxLength', 'Response exceeded maximum length')
        }
        onDelta?.(output)
        continue
      }

      if (event.type === 'error') {
        terminal = true
        activeRunId = undefined
        throw new AiTextStreamError('provider', event.message)
      }

      if (event.type === 'completed') {
        terminal = true
        activeRunId = undefined
        if (event.status === 'cancelled') {
          throw new AiTextStreamError('cancelled')
        }
        if (event.status !== 'completed') {
          throw new AiTextStreamError('provider', `AI run ended with status: ${String(event.status)}`)
        }
        completed = true
        break
      }
    }

    if (stoppedReason) {
      throw new AiTextStreamError(stoppedReason)
    }
    if (!completed) {
      terminal = true
      activeRunId = undefined
      throw new AiTextStreamError('incomplete')
    }
    const trimmed = output.trim()
    if (!allowEmpty && !trimmed) {
      throw new AiTextStreamError('empty')
    }
    return allowEmpty ? output : trimmed
  }

  const workPromise = work()
  workPromise.catch(() => {})

  try {
    return await Promise.race([workPromise, raceStop])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
    if (!terminal && activeRunId) {
      const runId = activeRunId
      activeRunId = undefined
      controller.abort()
      cancelRunBestEffort(ai, runId)
    }
  }
}
