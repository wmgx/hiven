import { useEffect, useRef } from 'react'
import { localized } from '../../store'
import { t, type Locale } from '../../i18n'
import { finishImeComposition, shouldIgnoreImeKeyDown, startImeComposition } from '../../utils/imeKeyboard'
import type { ParamInputFrame } from '../../workspace/launcher/controller'
import { searchableFieldsMatch, type SearchableFields } from '../../workspace/searchRanking'
import { resolveDisplayTitle } from '../../workspace/launcher/display'
import { LauncherCommandTag, LauncherParamChipTrail } from './LauncherCommandTag'
import { LauncherHintKey } from './LauncherFooterHints'
import { EmptyState } from '../../ui/EmptyState'
import { paramOptions, resolveParamValueLabel, type ParamOption } from './launcherParamOptions'

type LauncherBranchChoicesProps = {
  frame: ParamInputFrame
  error: string | null
  busy: boolean
  locale: Locale
  headerClassName?: string
  bodyClassName?: string
  footerClassName?: string
  onQueryChange: (value: string) => void
  onSelectedIndexChange: (index: number) => void
  onCommit: (value?: unknown) => void
  onMultiToggle: (value: unknown) => void
  /** Empty ⌫ / Esc: stack-style one step (previous param or leave command). */
  onBack: () => void
  /** Command-tag ×: exit whole command to search list. */
  onExitCommand?: () => void
  /** ⇥ in the command's parameter sublayer. */
  onNextParam?: () => void
}

function paramOptionSearchFields(option: ParamOption): SearchableFields {
  const value = String(option.value)
  return {
    id: value,
    title: option.label,
    description: option.description,
    titleI18n: option.labelI18n,
    aliases: value === option.label ? undefined : [value],
  }
}

function filterParamOptions(options: ParamOption[], query: string, locale: Locale) {
  const q = query.trim().toLowerCase()
  if (!q) return options
  return options.filter((option) => searchableFieldsMatch(paramOptionSearchFields(option), q, locale))
}

export function LauncherBranchChoices({
  frame,
  error,
  busy,
  locale,
  headerClassName = 'global-launcher-header l-search',
  bodyClassName = 'global-launcher-body l-list opt',
  footerClassName = 'global-launcher-footer l-foot',
  onQueryChange,
  onSelectedIndexChange,
  onCommit,
  onMultiToggle,
  onBack,
  onExitCommand,
  onNextParam,
}: LauncherBranchChoicesProps) {
  const isSublayer = Boolean(frame.sublayer)
  const inputRef = useRef<HTMLInputElement>(null)
  const isImeComposingRef = useRef(false)
  const optionRefs = useRef(new Map<number, HTMLButtonElement>())
  const hoverArmedRef = useRef(false)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const params = frame.item.params ?? []
  const param = params[frame.paramIndex]
  const label = param ? localized(param.label, param.labelI18n, locale) : ''
  const isTextParam = param?.type === 'text' || param?.type === 'number'
  const isMultiParam = param?.type === 'multi-select'
  const options = param ? filterParamOptions(paramOptions(param, locale), frame.query, locale) : []
  // Text/number params may declare common values: ↑↓ fills one in, a click picks it; typing stays free.
  const suggestions = isTextParam && param ? paramOptions(param, locale) : []
  const suggestionIndex = suggestions.findIndex((option) => String(option.value) === frame.query)
  const nextParam = isSublayer && params.length > 1 ? params[(frame.paramIndex + 1) % params.length] : undefined
  const selectedIndex = Math.min(frame.selectedIndex, Math.max(0, options.length - 1))
  const currentMultiValue = param && isMultiParam && Array.isArray(frame.params[param.key])
    ? (frame.params[param.key] as unknown[]).map(String)
    : []
  const maxSelect = isMultiParam ? (param.maxSelect ?? options.length) : 1
  const selectedCount = currentMultiValue.length
  const reachedMax = isMultiParam && selectedCount >= maxSelect

  useEffect(() => {
    hoverArmedRef.current = false
    lastPointerRef.current = null
  }, [frame.paramIndex, frame.query])

  useEffect(() => {
    const row = optionRefs.current.get(selectedIndex)
    row?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  useEffect(() => {
    // A disabled input drops focus; refocus when busy clears (failed submit) as well.
    if (busy) return
    const raf = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [frame.paramIndex, busy])

  function commitTextParam() {
    if (!param || busy) return
    onCommit(frame.query)
  }

  function commitOption(value: unknown) {
    if (!param || busy) return
    if (isMultiParam) {
      onMultiToggle(value)
      return
    }
    onCommit(value)
  }

  function submitMultiParam() {
    if (!param || !isMultiParam || busy) return
    onCommit()
  }

  function commitSelectedParam() {
    if (isTextParam) commitTextParam()
    else if (isMultiParam) submitMultiParam()
    else if (options[selectedIndex]) commitOption(options[selectedIndex].value)
  }

  function handleCompositionStart() {
    startImeComposition(isImeComposingRef)
  }

  function handleCompositionEnd() {
    finishImeComposition(isImeComposingRef)
  }

  const breadcrumbChips: { label: string; value: string }[] = []
  for (let i = 0; !isSublayer && i < frame.paramIndex; i++) {
    const p = params[i]
    if (!p) break
    const val = frame.params[p.key]
    breadcrumbChips.push({ label: localized(p.label, p.labelI18n, locale), value: resolveParamValueLabel(p, val, locale) })
  }

  if (!param) return null
  const hint = param.hint ? localized(param.hint, param.hintI18n, locale) : ''
  const stepTag = !isSublayer && params.length > 1 ? `${frame.paramIndex + 1}/${params.length}` : ''
  const placeholder = isTextParam
    ? [isSublayer ? '' : label, hint || (param.type === 'number' ? t(locale, 'palette.inputNumber') : t(locale, 'palette.inputText'))]
        .filter(Boolean)
        .join(' — ')
    : [isSublayer ? '' : label, t(locale, 'palette.filterOptions')].filter(Boolean).join(' — ')
  const countLabel = isMultiParam
    ? t(locale, 'palette.selectedCountMax', { count: selectedCount, max: maxSelect })
    : stepTag
      ? `${stepTag} · ${label}`
      : label

  const commandTitle = resolveDisplayTitle(frame.item.display, locale)

  return (
    <>
      <div className={headerClassName}>
        <LauncherCommandTag
          title={commandTitle}
          icon={frame.item.display.icon}
          locale={locale}
          onRemove={onExitCommand ?? onBack}
        />
        <LauncherParamChipTrail chips={breadcrumbChips} />
        {isSublayer && <span className="launcher-param-chip"><span className="launcher-param-chip-label">{label}</span></span>}
        <input
          ref={inputRef}
          className={[isTextParam ? 'mono' : '', param.type === 'number' ? 'l-number-input' : ''].filter(Boolean).join(' ')}
          placeholder={placeholder}
          aria-label={label}
          value={frame.query}
          type={param.type === 'number' ? 'number' : 'text'}
          onChange={(event) => onQueryChange(event.target.value)}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onKeyDown={(event) => {
            if (event.key === 'Backspace' && frame.query === '' && !event.currentTarget.validity?.badInput) {
              if (shouldIgnoreImeKeyDown(event, isImeComposingRef)) return
              event.preventDefault()
              event.stopPropagation()
              // Stack-style: empty ⌫ steps back one param (or leaves command on first param).
              onBack()
              return
            }
            if (shouldIgnoreImeKeyDown(event, isImeComposingRef)) return
            if (event.key === 'Tab') {
              // ⇥ only moves between parameters; it never moves focus out to icon buttons.
              event.preventDefault()
              event.stopPropagation()
              if (isSublayer && !busy && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) onNextParam?.()
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              commitSelectedParam()
            }
            if (event.key === ' ' && isMultiParam && !frame.query) {
              event.preventDefault()
              event.stopPropagation()
              const opt = options[selectedIndex]
              if (opt) {
                const optKey = String(opt.value)
                const checked = currentMultiValue.includes(optKey)
                if (!reachedMax || checked) commitOption(opt.value)
              }
            }
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && suggestions.length > 0) {
              event.preventDefault()
              event.stopPropagation()
              const next = event.key === 'ArrowDown'
                ? Math.min(suggestionIndex + 1, suggestions.length - 1)
                : Math.max(suggestionIndex - 1, 0)
              onQueryChange(String(suggestions[next].value))
            }
            if (event.key === 'ArrowDown' && !isTextParam) {
              event.preventDefault()
              event.stopPropagation()
              onSelectedIndexChange(Math.min(selectedIndex + 1, Math.max(0, options.length - 1)))
            }
            if (event.key === 'ArrowUp' && !isTextParam) {
              event.preventDefault()
              event.stopPropagation()
              onSelectedIndexChange(Math.max(selectedIndex - 1, 0))
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onBack()
            }
          }}
          disabled={busy}
        />
        {busy ? (
          <span className="meta anim-running-pulse" aria-live="polite">...</span>
        ) : isSublayer && !isMultiParam ? (
          params.length > 1 ? <span className="meta">{frame.paramIndex + 1}/{params.length}</span> : null
        ) : (
          <span className="meta">{countLabel}</span>
        )}
      </div>
      {suggestions.length > 0 && (
        <div className={bodyClassName} data-no-drag data-launcher-scrollable>
          {suggestions.map((option, index) => (
            <button
              key={String(option.value)}
              type="button"
              tabIndex={-1}
              className={`l-option-row ${index === suggestionIndex ? 'sel selected' : ''}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { if (!busy) onCommit(option.value) }}
              disabled={busy}
            >
              <span className="opt-main">
                <span className="opt-title">{option.label}</span>
                {option.description && <span className="opt-desc">{option.description}</span>}
              </span>
              {index === suggestionIndex && <span className="r-kbd">↵</span>}
            </button>
          ))}
        </div>
      )}
      {!isTextParam && (
        <div
          className={bodyClassName}
          data-no-drag
          data-launcher-scrollable
          onMouseMove={(event) => {
            const prev = lastPointerRef.current
            const next = { x: event.clientX, y: event.clientY }
            lastPointerRef.current = next
            if (!prev) return
            const dx = next.x - prev.x
            const dy = next.y - prev.y
            if (dx * dx + dy * dy < 4) return
            hoverArmedRef.current = true
            const row = (event.target as HTMLElement | null)?.closest?.('[data-option-index]')
            if (row instanceof HTMLElement) {
              const idx = Number(row.dataset.optionIndex)
              if (Number.isFinite(idx)) onSelectedIndexChange(idx)
            }
          }}
        >
          {options.map((option, index) => {
            const optionKey = String(option.value)
            const isChecked = currentMultiValue.includes(optionKey)
            const isSelected = selectedIndex === index
            const disabled = busy || (isMultiParam && reachedMax && !isChecked)
            return (
              <button
                key={optionKey}
                ref={(el) => {
                  if (el) optionRefs.current.set(index, el)
                  else optionRefs.current.delete(index)
                }}
                type="button"
                data-option-index={index}
                className={`l-option-row ${isSelected ? 'sel selected' : ''} ${disabled ? 'disabled' : ''}`}
                onClick={() => { if (!disabled) commitOption(option.value) }}
                onMouseEnter={() => { if (hoverArmedRef.current) onSelectedIndexChange(index) }}
                disabled={disabled}
              >
                {isMultiParam && <span className={`check ${isChecked ? 'on' : ''}`}>{isChecked ? '✓' : ''}</span>}
                <span className="opt-main">
                  <span className="opt-title">{option.label}</span>
                  {option.description && <span className="opt-desc">{option.description}</span>}
                </span>
                {!isMultiParam && isSelected && <span className="r-kbd">↵</span>}
              </button>
            )
          })}
          {options.length === 0 && (
            <EmptyState
              title={t(locale, 'palette.noOptions')}
              hint={t(locale, 'palette.noOptionsHint')}
            />
          )}
        </div>
      )}
      {error && (
        <div className="px-3.5 py-1.5 text-[length:var(--text-xs)]" style={{ color: 'var(--destructive)' }}>{error}</div>
      )}
      <div className={footerClassName}>
        {(!isTextParam || suggestions.length > 0) && <LauncherHintKey keys="↑↓" label={t(locale, 'palette.navigate')} />}
        {isMultiParam && <LauncherHintKey keys="␣" label={t(locale, 'palette.select')} />}
        {isSublayer ? (
          <>
            <LauncherHintKey keys="↵" label={isMultiParam ? t(locale, 'palette.submit') : t(locale, 'palette.select')} />
            {nextParam && <LauncherHintKey keys="⇥" label={t(locale, 'palette.nextParamNamed', { label: localized(nextParam.label, nextParam.labelI18n, locale) })} />}
            <LauncherHintKey keys="esc" label={t(locale, 'palette.cancelParams')} />
          </>
        ) : (
          <>
            <LauncherHintKey keys="↵" label={isMultiParam ? t(locale, 'palette.submit') : t(locale, 'palette.select')} />
            <LauncherHintKey keys="esc" label={t(locale, 'palette.back')} />
          </>
        )}
      </div>
    </>
  )
}
