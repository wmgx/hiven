import { AiTextStreamError, runAiTextStream, type AiPreflightReason, type AiPreflightResult, type PluginAiApi } from '@hiven/plugin'
import { AI_CANDIDATE_LIMITS, candidatePrompt, parseCandidate, validCandidateInput, type CandidateInput, type RegexCandidate } from './aiCandidate'
import { createRegexExecution } from './regexExecution'

export type CandidateValidation = { kind: 'positive' | 'negative'; index: number; passed: boolean }
export type CandidateFailure = 'blocked' | 'limits' | 'model' | 'response' | 'timeout' | 'invalid' | 'validation' | 'changed'
export type AiCandidateState = {
  status: 'idle' | 'checking' | 'generating' | 'validating' | 'ready' | 'failed' | 'cancelled'
  candidate?: RegexCandidate
  validation?: CandidateValidation[]
  reason?: CandidateFailure
  preflightReason?: AiPreflightReason
}

/** One explicitly requested candidate, bound to the editor and provider selection.
 * No editor mutation occurs here; adopt is the only release of a usable candidate. */
export function createAiCandidateSession(
  ai: PluginAiApi,
  onState: (state: AiCandidateState) => void,
  options: { execution?: ReturnType<typeof createRegexExecution>; generationMs?: number } = {},
) {
  const execution = options.execution ?? createRegexExecution()
  let state: AiCandidateState = { status: 'idle' }
  let revision = 0
  let disposed = false
  let active: { controller: AbortController; finish: () => void } | undefined
  const publish = (next: AiCandidateState) => {
    state = next
    if (!disposed) onState(next)
  }
  const stop = () => {
    revision++
    const pending = active
    active = undefined
    if (pending) {
      pending.controller.abort()
      pending.finish()
    }
    execution.cancel()
  }
  const invalidate = () => { stop(); publish({ status: 'idle' }) }
  const unsubscribe = ai.subscribePreflight?.(() => {
    const hadCandidate = state.status !== 'idle' && state.status !== 'cancelled'
    stop()
    if (hadCandidate) publish({ status: 'failed', reason: 'changed' })
  })

  const generate = async (raw: CandidateInput, approved?: AiPreflightResult): Promise<void> => {
    stop()
    if (disposed) return
    if (!validCandidateInput(raw)) { publish({ status: 'failed', reason: 'limits' }); return }
    const input: CandidateInput = { description: raw.description, positiveExamples: [...raw.positiveExamples], negativeExamples: [...raw.negativeExamples] }
    const identity = revision
    const current = () => !disposed && revision === identity
    const controller = new AbortController()
    let release!: () => void
    const stopped = new Promise<void>((resolve) => { release = resolve })
    const pending = { controller, finish: release }
    active = pending
    const fail = (reason: CandidateFailure, extra: Partial<AiCandidateState> = {}) => {
      if (current()) { stop(); publish({ ...extra, status: 'failed', reason }) }
    }
    const timer = setTimeout(() => fail('timeout'), options.generationMs ?? AI_CANDIDATE_LIMITS.generationMs)
    publish({ status: 'checking' })
    const work = async () => {
      try {
        const selection = approved ?? await ai.preflight?.({ capabilities: ['text.generate'], inputModalities: ['text'] })
        if (!current()) return
        if (selection?.status !== 'ready' || !selection.providerId || !selection.agentId) {
          fail('blocked', { preflightReason: selection?.reason }); return
        }
        publish({ status: 'generating' })
        let output: string
        try {
          output = await runAiTextStream({
            ai,
            request: {
              providerId: selection.providerId,
              agentId: selection.agentId,
              effort: selection.effort,
              capabilities: ['text.generate'],
              input: [{ type: 'text', text: candidatePrompt(input) }],
            },
            signal: controller.signal,
            requireRunStarted: true,
            allowEmpty: true,
            maxLength: AI_CANDIDATE_LIMITS.response,
          })
        } catch (error) {
          if (!current()) return
          if (error instanceof AiTextStreamError) {
            if (error.code === 'binding') { fail('changed'); return }
            if (error.code === 'maxLength' || error.code === 'incomplete' || error.code === 'empty') { fail('response'); return }
            if (error.code === 'timeout') { fail('timeout'); return }
          }
          fail('model')
          return
        }
        if (!current()) return
        clearTimeout(timer)
        const candidate = parseCandidate(output)
        if (!candidate) { fail('response'); return }
        publish({ status: 'validating' })
        // Even when examples are omitted, compilation is isolated and bounded.
        const compiled = await execution.run({ ...candidate, sourceText: '' })
        if (!current()) return
        if (compiled.status !== 'ready') { fail(compiled.status === 'timeout' ? 'timeout' : 'invalid'); return }
        const validation: CandidateValidation[] = []
        for (const kind of ['positive', 'negative'] as const) {
          const examples = kind === 'positive' ? input.positiveExamples : input.negativeExamples
          for (const [index, sourceText] of examples.entries()) {
            const result = await execution.run({ ...candidate, sourceText })
            if (!current()) return
            if (result.status !== 'ready') { fail(result.status === 'timeout' ? 'timeout' : 'invalid'); return }
            validation.push({ kind, index, passed: kind === 'positive' ? result.matches.length > 0 : result.matches.length === 0 })
          }
        }
        if (!current()) return
        active = undefined
        if (validation.some((item) => !item.passed)) publish({ status: 'failed', reason: 'validation', candidate, validation })
        else publish({ status: 'ready', candidate, validation })
      } catch {
        fail('model')
      } finally {
        clearTimeout(timer)
        if (active === pending) active = undefined
      }
    }
    await Promise.race([work(), stopped])
    // A provider may ignore abort; the identity guard also rejects its late events.
    if (!current()) clearTimeout(timer)
  }

  return {
    generate,
    invalidate,
    cancel: () => { stop(); publish({ status: 'cancelled' }) },
    adopt: (): RegexCandidate | null => {
      if (disposed || state.status !== 'ready' || !state.candidate) return null
      const candidate = { ...state.candidate }
      invalidate()
      return candidate
    },
    dispose: () => { disposed = true; stop(); unsubscribe?.() },
  }
}
