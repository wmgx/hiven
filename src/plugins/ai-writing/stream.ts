import { AiTextStreamError, runAiTextStream, type PluginAiApi } from '@hiven/plugin'
import { buildSummaryRequest, SummaryError, type SummaryLanguage, type SummaryPointLimit, type SummarySelection } from './prompt'

function aborted(): Error {
  const error = new Error('Summary cancelled')
  error.name = 'AbortError'
  return error
}

export async function streamSummary(
  ai: PluginAiApi,
  text: string,
  maxPoints: SummaryPointLimit,
  selection: SummarySelection,
  signal: AbortSignal,
  onText: (text: string) => void,
  language: SummaryLanguage = 'auto',
): Promise<string> {
  if (signal.aborted) throw aborted()
  const built = buildSummaryRequest(text, maxPoints, selection, signal, language)
  const request = {
    providerId: built.providerId,
    agentId: built.agentId,
    effort: built.effort,
    capabilities: built.capabilities,
    input: built.input,
  }
  try {
    return await runAiTextStream({ ai, request, signal, onDelta: onText })
  } catch (error) {
    if (error instanceof AiTextStreamError) {
      if (error.code === 'cancelled') throw aborted()
      if (error.code === 'binding') throw new SummaryError('binding')
      if (error.code === 'incomplete') throw new SummaryError('incomplete')
      if (error.code === 'empty') throw new SummaryError('empty')
      throw new SummaryError('provider', error.message)
    }
    throw error
  }
}
