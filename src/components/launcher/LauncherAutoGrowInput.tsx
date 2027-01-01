import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, type TextareaHTMLAttributes } from 'react'
import { lineHeightOf } from './measureWrappedLines'

const MAX_LINES = 4

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'rows'> & {
  value: string
  onChange?: (value: string) => void
}

/**
 * Single-line launcher input that soft-wraps and grows up to 4 lines, then
 * scrolls. Typing never inserts a line break; Enter stays with the host keys.
 */
export const LauncherAutoGrowInput = forwardRef<HTMLTextAreaElement, Props>(function LauncherAutoGrowInput(
  { value, onChange, className, onFocus, ...rest },
  forwardedRef,
) {
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const setRef = useCallback((node: HTMLTextAreaElement | null) => {
    ref.current = node
    if (typeof forwardedRef === 'function') forwardedRef(node)
    else if (forwardedRef) forwardedRef.current = node
  }, [forwardedRef])

  const measureHeight = useCallback(() => {
    const field = ref.current
    if (!field) return
    field.dataset.multiline = 'false'
    field.style.height = 'auto'
    let lineHeight = lineHeightOf(getComputedStyle(field))
    // A long placeholder must not make an empty input taller.
    if (field.value && field.scrollHeight > lineHeight * 1.5) field.dataset.multiline = 'true'
    lineHeight = lineHeightOf(getComputedStyle(field))
    const lines = field.value ? Math.max(1, Math.round(field.scrollHeight / lineHeight)) : 1
    field.style.height = `${Math.min(lines, MAX_LINES) * lineHeight}px`
  }, [])

  useLayoutEffect(() => {
    measureHeight()
  }, [value, measureHeight])

  useEffect(() => {
    const field = ref.current
    if (!field || typeof ResizeObserver === 'undefined') return
    let lastWidth = field.clientWidth
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === lastWidth) return
      lastWidth = field.clientWidth
      measureHeight()
    })
    observer.observe(field)
    return () => observer.disconnect()
  }, [measureHeight])

  useEffect(() => {
    const field = ref.current
    if (!field) return
    const blockBreaks = (event: InputEvent) => {
      if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') event.preventDefault()
    }
    field.addEventListener('beforeinput', blockBreaks)
    return () => field.removeEventListener('beforeinput', blockBreaks)
  }, [])

  return (
    <textarea
      {...rest}
      ref={setRef}
      rows={1}
      wrap="soft"
      // Wrapped lines past 4 scroll inside the field; the launcher wheel guard must let them.
      data-launcher-scrollable
      value={value}
      className={['l-search-field', className].filter(Boolean).join(' ')}
      onChange={(event) => onChange?.(event.target.value.replace(/[\r\n]+/g, ''))}
      onFocus={(event) => {
        // Remount + programmatic focus (e.g. Esc back to the list) lands at 0; resume at the end.
        // A mouse click places its caret after this, so clicks still win.
        const field = event.currentTarget
        if (field.selectionStart === 0 && field.selectionEnd === 0 && field.value.length > 0) {
          field.setSelectionRange(field.value.length, field.value.length)
        }
        onFocus?.(event)
      }}
    />
  )
})
