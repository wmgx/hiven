import { useEffect, useLayoutEffect, useRef } from 'react'

/**
 * Dismisses transient inline feedback on the next user input/click/keystroke,
 * attaching document capture listeners ONLY while `active` is true.
 */
export function useDismissOnUserInteraction(
  active: boolean,
  ignoreButtonSelector: string,
  onDismiss: () => void,
): void {
  const onDismissRef = useRef(onDismiss)
  useLayoutEffect(() => {
    onDismissRef.current = onDismiss
  })

  useEffect(() => {
    if (!active) return
    const handleEvent = (event: Event) => {
      if (
        event.type === 'pointerdown' &&
        event.target instanceof Element &&
        event.target.closest(ignoreButtonSelector)
      ) {
        return
      }
      if (event.type === 'keydown') {
        const keyEvent = event as KeyboardEvent
        if (keyEvent.key === 'Tab') return
        if (
          (keyEvent.key === 'Enter' || keyEvent.key === ' ') &&
          keyEvent.target instanceof Element &&
          keyEvent.target.closest(ignoreButtonSelector)
        ) {
          return
        }
      }
      onDismissRef.current()
    }
    document.addEventListener('input', handleEvent, true)
    document.addEventListener('pointerdown', handleEvent, true)
    document.addEventListener('keydown', handleEvent, true)
    return () => {
      document.removeEventListener('input', handleEvent, true)
      document.removeEventListener('pointerdown', handleEvent, true)
      document.removeEventListener('keydown', handleEvent, true)
    }
  }, [active, ignoreButtonSelector])
}
