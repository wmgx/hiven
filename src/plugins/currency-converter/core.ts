import BigNumber from 'bignumber.js'
import type { LauncherDynamicContext } from '@hiven/plugin'
import { assetNames, currencyCodes, MAX_TARGETS } from './parse'

const RATES_URL = 'https://api.frankfurter.dev/v2/rates?base=USD'
const RATES_CACHE_KEY = 'rates-cache'
const RATES_TTL_MS = 60 * 60 * 1000
const displayNamesByLocale = new Map<string, Intl.DisplayNames>()

function displayNamesForLocale(locale: string): Intl.DisplayNames {
  const normalized = locale || 'en'
  let displayNames = displayNamesByLocale.get(normalized)
  if (!displayNames) {
    try {
      displayNames = new Intl.DisplayNames(normalized, { type: 'currency', fallback: 'none' })
    } catch {
      displayNames = new Intl.DisplayNames('en', { type: 'currency', fallback: 'none' })
    }
    displayNamesByLocale.set(normalized, displayNames)
  }
  return displayNames
}

export function currencyDisplayName(code: string, locale: string): string | undefined {
  const localizedName = code.length === 3 ? displayNamesForLocale(locale).of(code) : undefined
  if (localizedName) return localizedName
  if (assetNames[code]) return assetNames[code]
  return code.length === 3 ? displayNamesForLocale('en').of(code) : undefined
}

export function getCurrencyOptions(locale: string) {
  return [...currencyCodes].map((code) => {
    const name = currencyDisplayName(code, locale)
    return { value: code, label: name ? `${code} · ${name}` : code, name }
  })
}

export type Rate = { rate: number; date: string }
type Conversion = { amount: number; from: string; to: string; value: number; date: string; rate?: number }
export type HistoryEntry = Conversion & { savedAt: number }
export type Settings = { retentionDays: number; maxEntries: number }
export const defaults: Settings = { retentionDays: 30, maxEntries: 50 }
export const HISTORY_KEY = 'history'
const TARGETS_KEY = 'targets'
export const defaultTargets = ['CNY', 'USD', 'EUR', 'JPY', 'HKD', 'GBP']
const TARGETS_CACHE_TTL_MS = 5_000
let targetsCache: { value: Promise<string[]>; expiresAt: number } | undefined

function validTargets(value: unknown) {
  if (!Array.isArray(value)) return undefined
  const codes = value.filter((code): code is string => typeof code === 'string' && currencyCodes.has(code))
  return codes.length ? [...new Set(codes)].slice(0, MAX_TARGETS) : undefined
}

/** Saved target list with short TTL so cross-window edits propagate quickly without hitting KV on every keystroke. */
export function loadTargets(storage: LauncherDynamicContext['storage']) {
  const now = Date.now()
  if (!targetsCache || targetsCache.expiresAt <= now) {
    const value = Promise.resolve()
      .then(() => storage.kv.get<unknown>(TARGETS_KEY))
      .then((raw) => validTargets(raw) ?? defaultTargets)
      .catch(() => defaultTargets)
    targetsCache = { value, expiresAt: now + TARGETS_CACHE_TTL_MS }
  }
  return targetsCache.value
}

export async function saveTargets(storage: LauncherDynamicContext['storage'], targets: string[]) {
  const next = validTargets(targets) ?? defaultTargets
  targetsCache = { value: Promise.resolve(next), expiresAt: Date.now() + TARGETS_CACHE_TTL_MS }
  await storage.kv.set(TARGETS_KEY, next)
  return next
}

export function firstTarget(targets: readonly string[], from: string) {
  return targets.find((code) => code !== from) ?? (from === 'USD' ? 'CNY' : 'USD')
}
let cached: { rates: Map<string, Rate>; expires: number } | undefined
let pending: Promise<Map<string, Rate> | undefined> | undefined

type PersistedRates = {
  savedAt: number
  rates: Array<[string, Rate]>
}

function parsePersistedRates(raw: unknown): { savedAt: number; rates: Map<string, Rate> } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Partial<PersistedRates>
  if (typeof record.savedAt !== 'number' || !Number.isFinite(record.savedAt) || !Array.isArray(record.rates)) {
    return undefined
  }
  const rates = new Map<string, Rate>()
  for (const entry of record.rates) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [quote, detail] = entry
    if (
      typeof quote === 'string' && /^[A-Z]{3,4}$/.test(quote) &&
      detail && typeof detail === 'object' &&
      typeof detail.rate === 'number' && Number.isFinite(detail.rate) && detail.rate > 0 &&
      typeof detail.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(detail.date)
    ) {
      rates.set(quote, { rate: detail.rate, date: detail.date })
    }
  }
  if (!rates.size) return undefined
  return { savedAt: record.savedAt, rates }
}

export async function readCachedRates(
  storage?: LauncherDynamicContext['storage'],
): Promise<{ savedAt: number; rates: Map<string, Rate> } | undefined> {
  if (cached) {
    return { savedAt: cached.expires - RATES_TTL_MS, rates: cached.rates }
  }
  if (!storage?.kv?.get) return undefined
  try {
    return parsePersistedRates(await storage.kv.get<unknown>(RATES_CACHE_KEY))
  } catch {
    return undefined
  }
}

export function retainedHistory(entries: HistoryEntry[], settings: unknown, now: number) {
  const { retentionDays = defaults.retentionDays, maxEntries = defaults.maxEntries } = (settings ?? {}) as Partial<Settings>
  const days = Number.isInteger(retentionDays) ? Math.max(1, Math.min(365, retentionDays)) : defaults.retentionDays
  const limit = Number.isInteger(maxEntries) ? Math.max(1, Math.min(100, maxEntries)) : defaults.maxEntries
  return entries.filter((entry) => entry.savedAt >= now - days * 86_400_000).slice(0, limit)
}

export async function remember(storage: LauncherDynamicContext['storage'], entry: HistoryEntry, settings: unknown) {
  const { kv } = storage
  for (let attempt = 0; attempt < 3; attempt++) {
    const previous = await kv.get<HistoryEntry[]>(HISTORY_KEY)
    const otherEntries = (previous ?? []).filter(({ amount, from, to }) => amount !== entry.amount || from !== entry.from || to !== entry.to)
    const entries = retainedHistory([entry, ...otherEntries], settings, entry.savedAt)
    const { committed } = await kv.batch({
      checks: [{ key: HISTORY_KEY, expected: previous }],
      operations: [{ type: 'set', key: HISTORY_KEY, value: entries }],
    })
    if (committed) return entries
  }
  throw new Error('Currency history write conflict')
}

export function getRates(
  network: LauncherDynamicContext['network'],
  storage?: LauncherDynamicContext['storage'],
) {
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.rates)
  pending ??= (async () => {
    const persisted = await readCachedRates(storage)
    if (persisted && Date.now() - persisted.savedAt < RATES_TTL_MS) {
      cached = { rates: persisted.rates, expires: persisted.savedAt + RATES_TTL_MS }
      return persisted.rates
    }
    const staleFallback = cached?.rates ?? persisted?.rates
    try {
      const response = await network.request({ url: RATES_URL })
      if (response.status !== 200) return staleFallback
      const rows: unknown = JSON.parse(response.body)
      if (!Array.isArray(rows)) return staleFallback
      const rates = new Map<string, Rate>()
      for (const row of rows) {
        if (row?.base === 'USD' && typeof row.quote === 'string' && /^[A-Z]{3,4}$/.test(row.quote)
          && Number.isFinite(row.rate) && row.rate > 0
          && typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
          rates.set(row.quote, { rate: row.rate, date: row.date })
        }
      }
      if (!rates.size) return staleFallback
      const savedAt = Date.now()
      cached = { rates, expires: savedAt + RATES_TTL_MS }
      if (typeof storage?.kv?.set === 'function') {
        void storage.kv.set(RATES_CACHE_KEY, { savedAt, rates: [...rates.entries()] }).catch(() => undefined)
      }
      return rates
    } catch {
      return staleFallback
    }
  })().finally(() => { pending = undefined })
  return pending
}

export function convert(rates: Map<string, Rate> | undefined, amount: number, from: string, to: string): Conversion | undefined {
  const source = rates?.get(from)
  const target = rates?.get(to)
  if (!source || !target) return undefined
  const bnRate = new BigNumber(target.rate).div(source.rate)
  const bnValue = new BigNumber(amount).times(bnRate)
  const rate = bnRate.toNumber()
  const value = bnValue.toNumber()
  if (!Number.isFinite(value) || !Number.isFinite(rate)) return undefined
  const date = source.date < target.date ? source.date : target.date
  return { amount, from, to, value, date, rate }
}

const fractionDigits = new Map<string, number | undefined>()
function currencyDigits(code: string) {
  if (!fractionDigits.has(code)) {
    let digits: number | undefined
    if (code.length === 3 && !Object.hasOwn(assetNames, code)) {
      try {
        digits = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits
      } catch {
        digits = undefined
      }
    }
    fractionDigits.set(code, digits)
  }
  return fractionDigits.get(code)
}

/** Fiat keeps its own minor units (CNY 2, JPY 0); crypto/metals and sub-unit values keep significant digits. */
export function formatMoney(value: number, code: string, locale: string, useGrouping = true) {
  const digits = currencyDigits(code)
  const abs = Math.abs(value)
  const options: Intl.NumberFormatOptions = abs > 0 && abs < 1
    ? { maximumSignificantDigits: digits === undefined ? 6 : 4 }
    : digits === undefined ? { maximumFractionDigits: 6 } : { minimumFractionDigits: digits, maximumFractionDigits: digits }
  return new Intl.NumberFormat(locale, { ...options, useGrouping }).format(value)
}

export function formatConversion(conversion: Conversion, ctx: Pick<LauncherDynamicContext, 'locale' | 't'>) {
  const { amount, from, to, value, date } = conversion
  const rate = conversion.rate ?? (amount ? value / amount : undefined)
  const amountText = new Intl.NumberFormat(ctx.locale, { maximumFractionDigits: 8 }).format(amount)
  const valueText = formatMoney(value, to, ctx.locale)
  const rateFormat = new Intl.NumberFormat(ctx.locale, { maximumSignificantDigits: 5 })
  const rateText = rate === undefined ? '' : `1 ${from} = ${rateFormat.format(rate)} ${to}`
  const reverseText = rate ? `1 ${to} = ${rateFormat.format(1 / rate)} ${from}` : ''
  const dateText = ctx.t('rateDate', { date })
  return {
    title: `${amountText} ${from} ≈ ${valueText} ${to}`,
    subtitle: rateText ? `${rateText} · ${dateText}` : dateText,
    icon: 'Coins',
    rate: rateText,
    reverse: reverseText,
    date: dateText,
    value: valueText,
    // Copy a plain number (no grouping, '.' decimal) so it pastes cleanly into forms and sheets.
    text: formatMoney(value, to, 'en', false),
  }
}
