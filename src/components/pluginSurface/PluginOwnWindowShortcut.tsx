import { useEffect, useLayoutEffect, useRef } from 'react'
import { hasOpenHostOverlay } from '../../utils/localEscapeLayer'

/** ⌘D belongs to the user on every tool page, ahead of editors that bind it themselves. */
export function PluginOwnWindowShortcut({ disabled, onKeep }: { disabled: boolean; onKeep: () => void }) {
  const latest = useRef({ disabled, onKeep })
  useLayoutEffect(() => {
    latest.current = { disabled, onKeep }
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'd' || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || latest.current.disabled || hasOpenHostOverlay(event)) return
      latest.current.onKeep()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
  return null
}
