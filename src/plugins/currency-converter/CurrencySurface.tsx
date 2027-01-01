import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, Button, CommandInput, ShortcutKey, SurfaceActionButton, SurfaceError, SurfaceHeaderActions, SurfaceHeaderField, SurfaceStatus, ValueChip, useShortcuts, useSurfaceActions, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import { convert, defaultTargets, formatConversion, getRates, loadTargets, readCachedRates, remember, retainedHistory, saveTargets, HISTORY_KEY, type HistoryEntry, type Rate, type Settings } from './core'
import { MAX_TARGETS, parseAmount, parseQuery } from './parse'
import { currencyFlag, symbols, useCurrencyOptions } from './currencyDisplay'
import './style.css'

type Draft = { amountText: string; from: string; picked: string[] }
type Conversion = NonNullable<ReturnType<typeof convert>>
/** One T1 row: a live result for a target currency, or a saved conversion. */
type Item = { id: string; group: 'results' | 'recent'; code: string; conversion?: Conversion; subtitle: string; historyEntry?: HistoryEntry }
const HISTORY_ROWS = 5

export function CurrencySurface({ host, initialText = '', locale, settings, t }: PluginSurfaceProps<Settings>) {
  const options = useCurrencyOptions(locale)
  const names = new Map(options.map(option => [option.value, option.description]))
  const [query, setQuery] = useState(initialText)
  const [draft, setDraft] = useState(() => mergeQuery({ amountText: '1', from: 'USD', picked: [] }, initialText))
  const [selected, setSelected] = useState<string | undefined>()
  const [targets, setTargets] = useState(defaultTargets)
  const [rates, setRates] = useState<Map<string, Rate> | undefined>()
  const [loading, setLoading] = useState(true)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [reloadNonce, setReloadNonce] = useState(0)

  const { storage: hostStorage, network: hostNetwork, showMessage: hostShowMessage } = host
  const showMessageRef = useRef(hostShowMessage)
  const tRef = useRef(t)
  useLayoutEffect(() => {
    showMessageRef.current = hostShowMessage
    tRef.current = t
  })

  useEffect(() => {
    let active = true
    void loadTargets(hostStorage).then((value) => { if (active) setTargets(value) })
    return () => { active = false }
  }, [hostStorage])

  useEffect(() => {
    let active = true
    void hostStorage.kv.get<HistoryEntry[]>(HISTORY_KEY).then((stored) => {
      if (active) setHistory(retainedHistory(stored ?? [], settings, Date.now()))
    }).catch(() => { if (active) showMessageRef.current(tRef.current('historyReadFailed'), 'warning') })
    return () => { active = false }
  }, [hostStorage, settings])

  useEffect(() => {
    let active = true
    let settled = false
    // Saved rates carry their date; the fresh ones replace them when they arrive.
    void readCachedRates(hostStorage).then((saved) => { if (active && !settled && saved) setRates(saved.rates) })
    void getRates(hostNetwork, hostStorage).then((value) => {
      if (!active) return
      settled = true
      setRates(value)
      setLoading(false)
    })
    return () => { active = false }
  }, [hostNetwork, hostStorage, reloadNonce])

  const retryRates = useCallback(() => {
    setLoading(true)
    setReloadNonce((n) => n + 1)
  }, [])

  const amount = parseAmount(draft.amountText)
  // Mid-typing ("100 j") keeps the last valid results; the error row only shows after a pause.
  const unrecognized = Boolean(query.trim() && !parseQuery(query))
  const [errorQuery, setErrorQuery] = useState<string | null>(null)
  useEffect(() => {
    if (!unrecognized) return
    const timer = window.setTimeout(() => setErrorQuery(query), 600)
    return () => window.clearTimeout(timer)
  }, [query, unrecognized])
  const showError = unrecognized && errorQuery === query
  // Targets typed in the query come first (temporarily), then the saved list.
  const codes = [...new Set([...draft.picked, ...targets])].filter(code => code !== draft.from)
  const results: Item[] = codes.map((code) => {
    const conversion = amount === null ? undefined : convert(rates, amount, draft.from, code)
    const rate = conversion && formatConversion(conversion, { locale, t }).rate
    return { id: 'r:' + code, group: 'results', code, conversion, subtitle: [names.get(code) ?? code, rate].filter(Boolean).join(' · ') }
  })
  const recent: Item[] = history.slice(0, HISTORY_ROWS).map((entry) => ({
    id: `h:${entry.savedAt}:${entry.from}${entry.to}${entry.amount}`,
    group: 'recent',
    code: entry.to,
    conversion: entry,
    historyEntry: entry,
    subtitle: `${formatAmount(entry.amount, locale)} ${entry.from} · ${new Date(entry.savedAt).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
  }))
  const items = [...results, ...recent]
  const current = items.find(item => item.id === selected) ?? items[0]
  const date = results.find(item => item.conversion)?.conversion?.date
  const status = loading ? t('loading') : !rates ? t('unavailable') : amount === null ? t('invalidAmount') : date ? t('rateDate', { date }) : ''

  function updateQuery(text: string) {
    setQuery(text)
    if (!text.trim()) {
      setDraft((prev) => ({ amountText: '1', from: prev.from, picked: [] }))
      return
    }
    const next = mergeQuery(draft, text)
    setDraft(next)
    if (next.picked[0] && next.picked.join() !== draft.picked.join()) setSelected('r:' + next.picked[0])
  }

  function editDraft(next: Draft) {
    setDraft(next)
    setQuery(`${next.amountText} ${next.from}${next.picked.length ? ` to ${next.picked.join(', ')}` : ''}`)
  }

  async function writeCopy(item = current, notify = true) {
    if (!item?.conversion) return
    await host.clipboard.writeText(formatConversion(item.conversion, { locale, t }).text)
    if (notify) host.showMessage(t('copied'), 'success')
    if (item.group === 'recent') return
    try {
      setHistory(await rememberNow(host.storage, item.conversion, settings))
    } catch {
      host.showMessage(t('historyFailed'), 'warning')
    }
  }

  async function copy(item = current) {
    try {
      await writeCopy(item, true)
    } catch {
      host.showMessage(t('copyFailed'), 'error')
    }
  }

  function handleRowActivate(item: Item) {
    if (item.group === 'recent' && item.historyEntry) {
      const entry = item.historyEntry
      editDraft({ amountText: String(entry.amount), from: entry.from, picked: [entry.to] })
      setSelected('r:' + entry.to)
      return
    }
    setSelected(item.id)
    void copy(item)
  }

  function swap() {
    if (current?.group !== 'results') return
    const previous = draft.from
    const picked = draft.picked.includes(current.code) ? draft.picked.map(code => code === current.code ? previous : code)
      : targets.includes(previous) ? draft.picked : [previous, ...draft.picked]
    editDraft({ ...draft, from: current.code, picked })
    setSelected('r:' + previous)
  }

  function updateTargets(next: string[]) {
    if (!next.length) return false
    void saveTargets(host.storage, next).then(setTargets).catch(() => host.showMessage(t('targetsFailed'), 'warning'))
  }

  const actions: SurfaceActionDefinition[] = [
    { id: 'swap', label: t('swap'), shortcut: 'mod+s', disabled: current?.group !== 'results', run: swap },
    ...(!host.OutputActions ? [{ id: 'copy', label: t('copy'), shortcut: 'enter', disabled: !current?.conversion, run: () => copy() }] : []),
  ]
  useSurfaceActions(actions)

  const move = (step: number) => {
    if (!items.length) return false
    const index = Math.max(0, items.indexOf(current!))
    setSelected(items[Math.max(0, Math.min(items.length - 1, index + step))].id)
  }
  const keys = useShortcuts({
    arrowdown: () => move(1),
    arrowup: () => move(-1),
    ...Object.fromEntries(items.slice(0, 9).map((item, index) => [`mod+${index + 1}`, () => { setSelected(item.id); void copy(item) }])),
  })

  return (
    <div className="currency-surface" {...keys.handlers}>
      <SurfaceHeaderField>
        <CommandInput value={query} onChange={updateQuery} placeholder={t('hint')} />
      </SurfaceHeaderField>
      <SurfaceHeaderActions>
        <ValueChip hideLabel label={t('from')} value={draft.from} options={options}
          onChange={(code) => { if (typeof code === 'string') editDraft({ ...draft, from: code }) }} />
        <ValueChip label={t('targets')} value={targets} options={options} multiple maxSelect={MAX_TARGETS}
          onChange={(next) => Array.isArray(next) ? updateTargets(next) : false} />
      </SurfaceHeaderActions>
      {showError && <SurfaceError>{t('unrecognized')}</SurfaceError>}
      <SurfaceStatus>{status}</SurfaceStatus>
      <div className="currency-base-strip">
        <span className="currency-base-summary">
          <span aria-hidden="true">{currencyFlag(draft.from)}</span>
          <strong>{amount !== null ? formatAmount(amount, locale) : draft.amountText} {draft.from}</strong>
          {names.get(draft.from) && <small>{names.get(draft.from)}</small>}
        </span>
        {!loading && !rates && (
          <Button type="button" variant="ghost" className="currency-retry" onClick={retryRates}>
            {t('retry')}
          </Button>
        )}
      </div>
      <div className="currency-list" role="listbox" aria-label={t('results')} data-command-content>
        {items.map((item, index) => <div key={item.id}>
          {item.group !== items[index - 1]?.group && <div className="hiven-row-group">{t(item.group)}</div>}
          <div role="option" aria-selected={item === current} className={`hiven-row currency-row${item === current ? ' is-selected' : ''}`}
            ref={element => { if (item === current) element?.scrollIntoView({ block: 'nearest' }) }}
            onPointerMove={event => { if ((event.movementX || event.movementY) && item !== current) setSelected(item.id) }}
            onMouseDown={event => event.preventDefault()}
            onClick={() => handleRowActivate(item)}>
            <span className="currency-row__flag" aria-hidden="true">{currencyFlag(item.code)}</span>
            <span className="hiven-row-text currency-row__meta">
              <span className="currency-row__code">{item.code}</span>
              <small>{item.subtitle}</small>
            </span>
            <span className={`currency-row__value${item.conversion ? '' : ' is-empty'}`}>
              {item.conversion ? <><small>{symbols[item.code]}</small>{formatConversion(item.conversion, { locale, t }).value}</> : '—'}
            </span>
            {index < 9 && <ShortcutKey shortcut={`mod+${index + 1}`} />}
          </div>
        </div>)}
      </div>
      <ActionBar>
        {host.OutputActions ? (
          <host.OutputActions
            text={current?.conversion ? formatConversion(current.conversion, { locale, t }).text : ''}
            copy={() => writeCopy(current, false)}
            disabled={!current?.conversion}
            more={[
              { id: 'swap', label: t('swap'), disabled: current?.group !== 'results', run: swap },
            ]}
          />
        ) : (
          actions.map(action => <SurfaceActionButton key={action.id} action={action} variant="ghost"
            className={action.id === 'copy' ? 'currency-action-primary' : undefined} onMouseDown={event => event.preventDefault()} />)
        )}
      </ActionBar>
    </div>
  )
}

function rememberNow(storage: PluginSurfaceProps<Settings>['host']['storage'], conversion: Conversion, settings: Settings) {
  return remember(storage, { ...conversion, savedAt: Date.now() }, settings)
}

function formatAmount(value: number, locale: string) {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 8 }).format(value)
}

/** The header field accepts partial input ("100", "100 jpy", "→ eur"); missing parts keep the current draft. */
function mergeQuery(previous: Draft, text: string): Draft {
  const parsed = parseQuery(text)
  if (!parsed) return previous
  return { amountText: parsed.amountText ?? previous.amountText, from: parsed.from ?? previous.from, picked: parsed.targets ?? [] }
}
