import { useCallback, useEffect, useRef, type RefObject } from 'react'

/**
 * Hover-selects launcher rows ONLY after real pointer movement (~2px threshold).
 * Initial overlap (opening under cursor or list re-rendering under cursor) never
 * steals keyboard/default selection.
 */
export function usePointerHoverSelection(
  resetKey: unknown,
  isKeyboardNavRef: RefObject<boolean>,
  setSelectedIndex: (index: number) => void,
) {
  const hoverSelectArmedRef = useRef(false)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    hoverSelectArmedRef.current = false
    lastPointerRef.current = null
  }, [resetKey])

  const handleHoverIndex = useCallback((index: number) => {
    if (!hoverSelectArmedRef.current || isKeyboardNavRef.current) return
    setSelectedIndex(index)
  }, [isKeyboardNavRef, setSelectedIndex])

  const handleMouseMove = useCallback((event: { clientX: number; clientY: number; target: EventTarget | null }) => {
    const prev = lastPointerRef.current
    const next = { x: event.clientX, y: event.clientY }
    lastPointerRef.current = next
    // First sample only records position — no select yet.
    if (!prev) return
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    // ~2px movement threshold filters layout/jitter without feeling laggy.
    if (dx * dx + dy * dy < 4) return

    hoverSelectArmedRef.current = true
    isKeyboardNavRef.current = false

    // After keyboard nav, mouseenter may not re-fire on the same row — pick under pointer.
    const row = (event.target as HTMLElement | null)?.closest?.('[data-launcher-row-index]')
    if (row instanceof HTMLElement) {
      const index = Number(row.dataset.launcherRowIndex)
      if (Number.isFinite(index)) setSelectedIndex(index)
    }
  }, [isKeyboardNavRef, setSelectedIndex])

  return { handleHoverIndex, handleMouseMove }
}
