import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import { finishImeComposition, shouldIgnoreImeKeyDown, startImeComposition } from '../utils/imeKeyboard'
import './ValueChip.css'

type Value = string | string[]
export type ValueChipProps = {
  label: string
  value: Value
  options?: Array<{ value: string; label: string; description?: string }>
  onChange(value: Value): void | boolean
  onOpen?(): void
  onPreview?(value: Value): void | boolean
  custom?: 'text' | 'number'
  multiple?: boolean
  disabled?: boolean
  emptyLabel?: string
  maxSelect?: number
  hideLabel?: boolean
  tabToOpen?: boolean
}

/** Selection is provisional until Enter/click; leaving the popup restores its opening value. */
export function ValueChip({ label, value, options = [], onChange, onPreview, onOpen, custom, multiple, disabled, emptyLabel, maxSelect, hideLabel = false, tabToOpen }: ValueChipProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const origin = useRef<Value>(value)
  // Focus goes back where it was when the menu opened: usually the typing field.
  const back = useRef<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [originValue, setOriginValue] = useState<Value>(value)
  const [query, setQuery] = useState('')
  const [draft, setDraft] = useState<Value>(value)
  const [selected, setSelected] = useState(0)
  const keyboardNavRef = useRef(false)
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number }>({ top: 0, left: 0, maxHeight: 320 })
  const showFilterInput = Boolean(custom || options.length > 5)
  const allowTabToOpen = tabToOpen ?? !hideLabel
  const filtered = custom ? options : options.filter(option => `${option.label} ${option.value} ${option.description ?? ''}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  const selectedValue = custom ? String(draft) : multiple ? draft : filtered[selected]?.value ?? draft
  const labels = (Array.isArray(value) ? value : [value]).map(item => options.find(option => option.value === item)?.label ?? item)
  // Long multi-selections read as "A, B +4" instead of a truncated list.
  const display = labels.length > 2 ? `${labels.slice(0, 2).join(', ')} +${labels.length - 2}` : labels.join(', ')
  const callbacks = useRef({ onChange, onPreview })
  useLayoutEffect(() => {
    callbacks.current = { onChange, onPreview }
  }, [onChange, onPreview])
  const restoreFocus = () => {
    const target = back.current?.isConnected ? back.current : trigger.current
    target?.focus({ preventScroll: true })
  }
  const cancel = () => { callbacks.current.onPreview?.(origin.current); setOpen(false); restoreFocus() }
  const cancelRef = useRef(cancel)
  useLayoutEffect(() => { cancelRef.current = cancel })
  const preview = (next: Value) => { setDraft(next); callbacks.current.onPreview?.(next) }
  const commit = (next = selectedValue, tabDirection: 0 | 1 | -1 = 0) => {
    if (!custom && !multiple && filtered.length === 0) return
    if (callbacks.current.onChange(next) === false) return
    setOpen(false)
    restoreFocus()
    if (tabDirection !== 0) {
      const chips = [...(trigger.current?.closest('[data-value-chips]')?.querySelectorAll<HTMLButtonElement>('[data-value-chip]:not(:disabled)') ?? [])]
      if (chips.length > 1) {
        const currentIndex = chips.indexOf(trigger.current!)
        const nextIndex = (currentIndex + tabDirection + chips.length) % chips.length
        const nextTrigger = chips[nextIndex]
        if (nextTrigger && nextTrigger !== trigger.current) requestAnimationFrame(() => nextTrigger.click())
      }
    }
  }
  useLayoutEffect(() => {
    if (!open || !trigger.current) return
    const rect = trigger.current.getBoundingClientRect()
    // Hang from the chip's left edge; near the right edge, align right edges instead.
    const width = popup.current?.offsetWidth ?? 260
    const left = rect.left + width > window.innerWidth - 16 ? rect.right - width : rect.left
    const margin = 8
    const gap = 6
    const below = Math.max(0, window.innerHeight - rect.bottom - gap - margin)
    const above = Math.max(0, rect.top - gap - margin)
    const naturalHeight = Math.min(320, popup.current?.scrollHeight ?? 320)
    const openAbove = below < Math.min(180, naturalHeight) && above > below
    const maxHeight = Math.max(110, Math.min(320, openAbove ? above : below))
    const actualHeight = Math.min(naturalHeight, maxHeight)
    const top = openAbove ? Math.max(margin, rect.top - gap - actualHeight) : rect.bottom + gap
    setPosition({ top, left: Math.max(margin, left), maxHeight })
    if (showFilterInput) input.current?.focus()
    else popup.current?.focus({ preventScroll: true })
  }, [open, filtered.length, showFilterInput])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup.current?.contains(event.target) && !trigger.current?.contains(event.target)) cancelRef.current()
    }
    // Intercept Escape at native capture level so Base UI Dialog's document-level dismiss
    // never closes the outer dialog alongside this dropdown, and scrollbar clicks can't deadlock Esc.
    const onEscapeCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || composing.current) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      cancelRef.current()
    }
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', onEscapeCapture, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', onEscapeCapture, true)
    }
  }, [open])
  const toggle = (item: string) => {
    const values = Array.isArray(draft) ? draft : []
    const next = values.includes(item) ? values.filter(value => value !== item) : values.length < (maxSelect ?? Infinity) ? [...values, item] : values
    preview(next)
  }
  return <>
    <button type="button" ref={trigger} data-value-chip className={`hiven-value-chip${hideLabel ? ' is-label-hidden' : ''}`} disabled={disabled}
      aria-label={`${label}: ${display}`} aria-expanded={open} aria-haspopup="listbox"
      // Like WebKit, a click must not move focus onto the chip itself.
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        if (open) { cancel(); return }
        back.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
        onOpen?.()
        const initialOrigin = Array.isArray(value) ? [...value] : value
        origin.current = initialOrigin
        setOriginValue(initialOrigin)
        setDraft(initialOrigin)
        setQuery(custom ? String(value) : '')
        keyboardNavRef.current = true
        setSelected(Math.max(0, options.findIndex(option => option.value === value)))
        setOpen(true)
      }} onKeyDown={event => { if (allowTabToOpen && event.key === 'Tab' && !event.shiftKey && !open) { event.preventDefault(); event.stopPropagation(); trigger.current?.click() } }}>
      {!hideLabel && <span>{label}</span>}<strong>{display || emptyLabel || '—'}</strong><ChevronDown size={12} />
    </button>
    {open && createPortal(<div ref={popup} tabIndex={-1} className="hiven-value-menu" style={{ top: position.top, left: position.left, maxHeight: position.maxHeight }} data-local-escape-layer
      onMouseDown={event => {
        if (event.target !== input.current) event.preventDefault()
      }}
      onKeyDown={event => {
        if (shouldIgnoreImeKeyDown(event, composing)) { event.stopPropagation(); return }
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          event.nativeEvent.stopImmediatePropagation()
          cancel()
        } else if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault()
          if (event.repeat) return
          const tabDir: 0 | 1 | -1 = event.key === 'Tab' ? (event.shiftKey ? -1 : 1) : 0
          commit(selectedValue, tabDir)
        } else if (multiple && event.key === ' ') {
          event.preventDefault()
          if (event.repeat) return
          if (filtered[selected]) toggle(filtered[selected].value)
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault()
          if (!filtered.length) return
          keyboardNavRef.current = true
          const next = Math.max(0, Math.min(filtered.length - 1, selected + (event.key === 'ArrowDown' ? 1 : -1)))
          setSelected(next)
          if (filtered[next] && !multiple) { preview(filtered[next].value); if (custom) setQuery(filtered[next].value) }
        }
      }}>
      {showFilterInput && <input ref={input} aria-label={label} placeholder={label} value={query} type={custom === 'number' ? 'number' : 'text'}
        onCompositionStart={() => startImeComposition(composing)} onCompositionEnd={() => finishImeComposition(composing)}
        onChange={event => { keyboardNavRef.current = true; setQuery(event.target.value); setSelected(0); if (custom) preview(event.target.value) }} />}
      {/* Portalled outside the launcher body: opt in to wheel scrolling explicitly. */}
      <div role="listbox" aria-label={label} aria-multiselectable={multiple || undefined} data-launcher-scrollable style={{ maxHeight: Math.max(64, position.maxHeight - (showFilterInput ? 48 : 16)) }}>
        {filtered.map((option, index) => {
          const isChecked = multiple ? Array.isArray(draft) && draft.includes(option.value) : originValue === option.value
          return <button key={option.value} type="button" role="option"
            aria-selected={multiple ? isChecked : index === selected}
            className={index === selected ? 'is-highlighted' : ''} tabIndex={-1}
            ref={element => {
              if (index === selected && keyboardNavRef.current) {
                keyboardNavRef.current = false
                element?.scrollIntoView({ block: 'nearest' })
              }
            }}
            onPointerMove={event => { if (!event.movementX && !event.movementY) return; keyboardNavRef.current = false; setSelected(index); if (!multiple) preview(option.value) }}
            onMouseDown={event => event.preventDefault()}
            onClick={() => multiple ? toggle(option.value) : commit(option.value)}>
            <span>{option.label}{option.description && <small>{option.description}</small>}</span>
            {isChecked && <Check size={13} className="hiven-value-menu-check" aria-hidden />}
          </button>
        })}
        {!filtered.length && emptyLabel && <p>{emptyLabel}</p>}
      </div>
    </div>, document.body)}
  </>
}
