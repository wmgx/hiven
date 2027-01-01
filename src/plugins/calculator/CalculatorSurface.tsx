import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, Button, SurfaceHeaderField, TextInput, useShortcuts } from '@hiven/plugin-ui'
import { readHistory, rememberCalculation, type HistoryEntry } from './history'
import './style.css'

let historyWrite = Promise.resolve()

function afterHistoryWrite<T>(task: () => Promise<T>): Promise<T> {
  return historyWrite.then(task)
}

function enqueueHistoryWrite(task: () => Promise<void>, onError: () => void): void {
  historyWrite = historyWrite.then(task).catch(onError)
}

type CalculatorSurfaceProps = PluginSurfaceProps & {
  calculate: (expression: string, variables?: ReadonlyMap<string, string>) => string | null
  calculateValue: (expression: string, variables?: ReadonlyMap<string, string>) => string | null
}

function resultSizeClass(value: string | null): string {
  const length = value?.length ?? 0
  if (length > 26) return ' is-compact'
  if (length > 16) return ' is-medium'
  return ''
}

export function CalculatorSurface({ host, initialText, t, calculate, calculateValue }: CalculatorSurfaceProps) {
  const initialExpression = initialText?.trim() ?? ''
  const [expression, setExpression] = useState(initialExpression)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [historyStatus, setHistoryStatus] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const [historyIndex, setHistoryIndex] = useState(-1)
  const [variables, setVariables] = useState<ReadonlyMap<string, string>>(() => new Map())
  const inputRef = useRef<HTMLInputElement>(null)
  const draftRef = useRef(initialExpression)
  const hostRef = useRef(host)
  const activeRowRef = useRef<HTMLLIElement>(null)
  useLayoutEffect(() => { activeRowRef.current?.scrollIntoView({ block: 'nearest' }) }, [historyIndex])
  useLayoutEffect(() => {
    hostRef.current = host
  }, [host])
  const assignment = expression.match(/^\s*([A-Za-z_]\w*)\s*=\s*(.*)$/s)
  const assignmentVar = assignment?.[1] ?? null
  const formula = assignment?.[2] ?? expression
  const result = useMemo(() => {
    const matched = expression.match(/^\s*([A-Za-z_]\w*)\s*=\s*(.*)$/s)
    return calculate(matched?.[2] ?? expression, variables)
  }, [calculate, expression, variables])
  const displayedResult = expression.trim() ? result : history[0]?.result ?? null

  useEffect(() => {
    let cancelled = false
    void afterHistoryWrite(() => hostRef.current.storage.kv.get('history')).then((stored) => {
      if (cancelled) return
      setHistory(readHistory(stored))
      setHistoryStatus('ready')
    }).catch(() => {
      if (!cancelled) setHistoryStatus('unavailable')
    })
    return () => { cancelled = true }
  }, [])

  const saveHistory = (next: HistoryEntry[]) => {
    setHistory(next)
    if (historyStatus !== 'ready') return
    enqueueHistoryWrite(
      () => hostRef.current.storage.kv.set('history', next),
      () => hostRef.current.showMessage(t('surface.historySaveFailed'), 'error'),
    )
  }

  const focusAtEnd = (value: string) => {
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.setSelectionRange(value.length, value.length)
    })
  }

  const applyExpression = (value: string, index = -1) => {
    setExpression(value)
    setHistoryIndex(index)
    if (index === -1) draftRef.current = value
    focusAtEnd(value)
  }

  const insertVariable = (name: string) => {
    const separator = expression && !/[\s(+\-*/^=,]$/.test(expression) ? ' ' : ''
    applyExpression(`${expression}${separator}${name}`)
  }

  const removeVariable = (name: string) => {
    setVariables((current) => {
      const next = new Map(current)
      next.delete(name)
      return next
    })
  }

  const commit = () => {
    if (!result || historyStatus === 'loading') return
    if (assignmentVar) {
      const value = calculateValue(formula, variables)
      if (value === null) return
      setVariables((current) => new Map(current).set(assignmentVar, value))
    }
    const normalizedExpression = expression.trim()
    saveHistory(rememberCalculation(history, { expression: normalizedExpression, result }))
    setExpression('')
    draftRef.current = ''
    setHistoryIndex(-1)
  }

  const navigateHistory = (direction: 'older' | 'newer') => {
    if (history.length === 0) return
    if (direction === 'older') {
      if (historyIndex === -1) draftRef.current = expression
      const nextIndex = Math.min(historyIndex + 1, history.length - 1)
      applyExpression(history[nextIndex].expression, nextIndex)
      return
    }
    if (historyIndex === -1) return
    const nextIndex = historyIndex - 1
    applyExpression(nextIndex < 0 ? draftRef.current : history[nextIndex].expression, nextIndex)
  }

  const keys = useShortcuts({
    arrowup: () => {
      const input = inputRef.current
      if (input?.selectionStart !== input?.selectionEnd) return false
      navigateHistory('older')
    },
    arrowdown: () => {
      const input = inputRef.current
      if (input?.selectionStart !== input?.selectionEnd || historyIndex === -1) return false
      navigateHistory('newer')
    },
  })

  return (
    <section className="calculator-surface" aria-label={t('surface.title')}>
      <SurfaceHeaderField>
          <TextInput
            ref={inputRef}
            id="calculator-expression"
            data-command-input
            aria-label={t('surface.expression')}
            className="calculator-surface__input"
            value={expression}
            onChange={(event) => {
              setExpression(event.target.value)
              setHistoryIndex(-1)
              draftRef.current = event.target.value
            }}
            {...keys.handlers}
            placeholder={t('surface.placeholder')}
            autoFocus
            data-plugin-surface-autofocus="sticky"
            autoComplete="off"
            spellCheck={false}
          />
      </SurfaceHeaderField>
      <main className="calculator-surface__body" data-command-content>

        <div className={`calculator-surface__result${expression.trim() && !result ? ' is-invalid' : ''}${resultSizeClass(displayedResult)}`} aria-live="polite">
          <span>{expression.trim() && !result
            ? t('surface.invalid')
            : assignment ? t('surface.assignHint', { name: assignment[1] }) : t('surface.result')}</span>
          <output title={displayedResult ?? undefined}>{displayedResult ?? '—'}</output>
        </div>

        {variables.size > 0 && (
          <div className="calculator-surface__variables" aria-label={t('surface.variables')} data-launcher-scrollable>
            <span>{t('surface.variables')}</span>
            {[...variables].map(([name, value]) => (
              <span key={name} className="calculator-surface__var-pill">
                <button
                  type="button"
                  className="calculator-surface__var-insert"
                  title={t('surface.insertVariable', { name })}
                  onClick={() => insertVariable(name)}
                >
                  <code>{name} = {value}</code>
                </button>
                <button
                  type="button"
                  className="calculator-surface__var-remove"
                  aria-label={t('surface.removeVariable', { name })}
                  onClick={() => removeVariable(name)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <ActionBar>{host.OutputActions && <host.OutputActions text={displayedResult ?? ''} primaryAction={{ label: t('surface.remember'), run: commit, disabled: !result || historyStatus === 'loading' }} />}</ActionBar>

        <section className="calculator-surface__history" aria-label={t('surface.history')}>
          <div className="calculator-surface__history-heading">
            <strong>{t('surface.history')}</strong>
            {history.length > 0 && (
              <Button variant="ghost" type="button" onClick={() => {
                saveHistory([])
                setHistoryIndex(-1)
              }}>
                {t('surface.clearHistory')}
              </Button>
            )}
          </div>
          {historyStatus === 'unavailable' && <p className="calculator-surface__history-hint">{t('surface.historyLoadFailed')}</p>}
          {historyStatus !== 'loading' && (history.length === 0 ? (
            <p>{t('surface.emptyHistory')}</p>
          ) : (
            <ol data-launcher-scrollable>
              {history.map((item, index) => (
                <li key={`${item.expression}:${item.result}`} ref={historyIndex === index ? activeRowRef : undefined} className={historyIndex === index ? 'is-active' : undefined}>
                  <Button variant="ghost" type="button" className="calculator-surface__history-expression"
                    title={t('surface.reuseExpression', { value: item.expression })}
                    aria-label={t('surface.reuseExpression', { value: item.expression })}
                    onClick={() => applyExpression(item.expression, index)}>
                    <span>{item.expression}</span>
                  </Button>
                  <Button variant="ghost" type="button" className="calculator-surface__history-result"
                    title={t('surface.reuseResult', { value: item.result })}
                    aria-label={t('surface.reuseResult', { value: item.result })}
                    onClick={() => applyExpression(item.result)}>
                    <strong>{item.result}</strong>
                  </Button>
                </li>
              ))}
            </ol>
          ))}
        </section>
      </main>
    </section>
  )
}
