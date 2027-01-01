import { useRef } from 'react'
import { finishImeComposition, shouldIgnoreImeKeyDown, startImeComposition } from '../utils/imeKeyboard'

export function useImeKeyboard() {
  const isImeComposingRef = useRef(false)
  const compositionGeneration = useRef(0)

  return {
    isImeComposingRef,
    onCompositionStart: () => {
      compositionGeneration.current += 1
      startImeComposition(isImeComposingRef)
    },
    onCompositionEnd: () => {
      const generation = compositionGeneration.current
      finishImeComposition(isImeComposingRef, (clear) => {
        window.setTimeout(() => {
          if (compositionGeneration.current === generation) clear()
        }, 0)
      })
    },
    onBlur: () => {
      compositionGeneration.current += 1
      isImeComposingRef.current = false
    },
    shouldIgnoreKeyDown: (event: Parameters<typeof shouldIgnoreImeKeyDown>[0]) =>
      shouldIgnoreImeKeyDown(event, isImeComposingRef),
  }
}
