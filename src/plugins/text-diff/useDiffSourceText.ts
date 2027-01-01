import { useCallback, useState } from 'react'
import type { DiffSourcePayload as DiffSource } from '@hiven/plugin'

/**
 * Local Diff source text (text-diff plugin only). Every source is an imported
 * snapshot; edits never write back to an editor pane.
 */
export function useDiffSourceText(source: DiffSource): [string, (text: string) => void] {
  const [state, setState] = useState(() => ({ source, text: source.text ?? '' }))
  const text = state.source === source ? state.text : (source.text ?? '')
  const write = useCallback((next: string) => setState({ source, text: next }), [source])
  return [text, write]
}
