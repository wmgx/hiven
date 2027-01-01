import type { LauncherDynamicContext } from '@hiven/plugin'
import type { DateTimeConversionResult } from './DateTimeSurface'

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

function formatLocalDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function formatOffsetDateTime(date: Date, offsetMinutes?: number): string {
  const off = offsetMinutes !== undefined ? offsetMinutes : -date.getTimezoneOffset()
  const shifted = new Date(date.getTime() + off * 60000)
  const iso = shifted.toISOString().replace(/\.\d{3}Z$/, '')
  const sign = off >= 0 ? '+' : '-'
  const absOff = Math.abs(off)
  const h = String(Math.floor(absOff / 60)).padStart(2, '0')
  const m = String(absOff % 60).padStart(2, '0')
  return `${iso.replace('T', ' ')}${sign}${h}:${m}`
}

export function formatOffsetLabel(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absoluteSeconds = Math.round(Math.abs(offsetMinutes) * 60)
  const seconds = absoluteSeconds % 60
  return `UTC${sign}${pad(Math.floor(absoluteSeconds / 3600))}:${pad(Math.floor(absoluteSeconds / 60) % 60)}${seconds ? `:${pad(seconds)}` : ''}`
}

function parseTzSuffix(str: string): { body: string; offsetMinutes: number | undefined } {
  if (/\dZ$/i.test(str)) return { body: str.slice(0, -1), offsetMinutes: 0 }
  const namedMatch = str.match(/\s+((?:utc|gmt)\s*(?:[+-]\s*\d{1,2}(?::?\d{2})?)?|z)\s*$/i)
  if (namedMatch) {
    const offset = parseTimezoneToken(namedMatch[1])
    return { body: str.slice(0, namedMatch.index!).trim(), offsetMinutes: offset ?? undefined }
  }

  const match = str.match(/\s*([+-])(\d{1,2})(?::?(\d{2}))?\s*$/)
  if (!match) {
    const bare = str.match(/\s*[+-]\s*$/)
    if (bare) return { body: str.slice(0, bare.index!).trim(), offsetMinutes: undefined }
    return { body: str, offsetMinutes: undefined }
  }

  const signIndex = str.indexOf(match[1], match.index)
  const body = str.slice(0, signIndex).trim()
  const previousChar = signIndex > 0 ? str[signIndex - 1] : ''
  if (previousChar && !/\s/.test(previousChar) && !/[Tt:]/.test(body)) {
    return { body: str, offsetMinutes: undefined }
  }
  const offset = parseOffsetValue(match[1], match[2], match[3])
  return { body, offsetMinutes: offset ?? undefined }
}

/** Explicit wall-clock fields never pass through the host's local DST rules. */
function parseOffsetCalendar(body: string, offsetMinutes: number): Date {
  const match = body.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/)
  if (!match) return new Date(NaN)
  const [, y, mo, d, h = '0', mi = '0', sec = '0', fraction = ''] = match
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, sec].map(Number)
  const milliseconds = Number(fraction.padEnd(3, '0'))
  const wall = new Date(0)
  wall.setUTCFullYear(year, month - 1, day)
  wall.setUTCHours(hour, minute, second, milliseconds)
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day
    || wall.getUTCHours() !== hour || wall.getUTCMinutes() !== minute || wall.getUTCSeconds() !== second) return new Date(NaN)
  return new Date(wall.getTime() - offsetMinutes * 60_000)
}

const CALENDAR_PATTERN = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/

/** Date-only and date-time text without an offset are both host-local wall-clock time. */
function parseLocalCalendar(body: string): Date {
  const match = body.match(CALENDAR_PATTERN)
  if (!match) return new Date(body)
  const [, y, mo, d, h = '0', mi = '0', sec = '0', fraction = ''] = match
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, sec].map(Number)
  const date = new Date(0)
  date.setFullYear(year, month - 1, day)
  date.setHours(hour, minute, second, Number(fraction.padEnd(3, '0')))
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
    || date.getMinutes() !== minute || date.getSeconds() !== second) return new Date(NaN)
  return date
}

function parseCalendarInput(input: string, selectedOffset?: number): Date {
  const { body, offsetMinutes } = parseTzSuffix(input)
  if (body !== input && offsetMinutes === undefined) return new Date(NaN)
  const offset = offsetMinutes ?? selectedOffset
  return offset === undefined ? parseLocalCalendar(body) : parseOffsetCalendar(body, offset)
}

function tryParseTimestamp(value: string): number {
  const n = Number(value)
  if (Number.isNaN(n) || !Number.isFinite(n) || value.length === 0) return NaN
  return n < 1e12 ? n * 1000 : n
}

function formatTimestamp(date: Date, unit: 's' | 'ms'): string {
  return unit === 's' ? `${Math.floor(date.getTime() / 1000)}` : `${date.getTime()}`
}

function parseOffsetValue(sign: string, hoursText: string, minutesText?: string): number | null {
  const hours = parseInt(hoursText, 10)
  const minutes = parseInt(minutesText || '0', 10)
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null
  return (sign === '+' ? 1 : -1) * (hours * 60 + minutes)
}

function parseTimezoneToken(value: string): number | null {
  const normalized = value.trim()
  if (/^(?:z|utc|gmt)$/i.test(normalized)) return 0
  const named = normalized.match(/^(?:utc|gmt)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i)
  if (named) return parseOffsetValue(named[1], named[2], named[3])
  const numeric = normalized.match(/^([+-])\s*(\d{1,2})(?::?(\d{2}))?$/)
  if (numeric) return parseOffsetValue(numeric[1], numeric[2], numeric[3])
  return null
}

function formatNowResult(date: Date, offsetMinutes?: number): string {
  const formattedDate = offsetMinutes === undefined
    ? formatLocalDateTime(date)
    : formatOffsetDateTime(date, offsetMinutes)
  return `${date.getTime()} | ${formattedDate}`
}

function parseUtcOffset(value: string): number | null {
  const offset = parseTimezoneToken(value)
  return offset === null ? null : offset
}

function parseNowOffset(value: string): { amount: number; unit: 'day' | 'hour' } | null {
  const match = value.match(/^now\s*\+\s*(\d+)\s*(d|day|days|h|hour|hours)$/i)
  if (!match) return null
  const amount = parseInt(match[1], 10)
  const unit = match[2].toLowerCase().startsWith('h') ? 'hour' : 'day'
  return { amount, unit }
}

const MIN_YEAR = 1970
const MAX_YEAR = 2100

type ParsedResult = {
  kind: 'datetime' | 'date' | 'timestamp'
  display: string
  value: string
  actionLabelKey: string
}

export class TimestampConversionError extends Error {
  readonly value: string

  constructor(value: string) {
    super(`Invalid date "${value}"`)
    this.value = value
  }
}

export function resultKindLabel(kind: ParsedResult['kind'], t: LauncherDynamicContext['t']): string {
  return t(`kind.${kind}`)
}

function nowResult(date: Date, offsetMinutes?: number): ParsedResult {
  const value = formatNowResult(date, offsetMinutes)
  return {
    kind: 'datetime',
    display: value,
    value,
    actionLabelKey: 'action.copyDateTime',
  }
}

export function parseNowExpression(query: string, now: Date): ParsedResult | null {
  const q = query.trim().toLowerCase()

  if (q === 'now') {
    return nowResult(now)
  }

  const nowOffset = parseNowOffset(q)
  if (nowOffset) {
    const date = new Date(now)
    if (nowOffset.unit === 'day') {
      date.setDate(date.getDate() + nowOffset.amount)
    } else {
      date.setHours(date.getHours() + nowOffset.amount)
    }
    return nowResult(date)
  }

  const utcOffsetMatch = q.match(/^now\s+(.+)$/)
  if (utcOffsetMatch) {
    const offsetMinutes = parseUtcOffset(utcOffsetMatch[1])
    if (offsetMinutes !== null) {
      return nowResult(now, offsetMinutes)
    }
  }

  if (/^now\s*[+-]\s*\d{1,2}(?::?\d{2})?$/.test(q)) {
    const offsetMinutes = parseTzSuffix(q.slice(3)).offsetMinutes
    if (offsetMinutes !== undefined) return nowResult(now, offsetMinutes)
  }

  return null
}

export function parseDateTimeQuery(query: string, now: Date): ParsedResult | null {
  const q = query.trim().toLowerCase()
  const nowParsed = parseNowExpression(query, now)
  if (nowParsed) return nowParsed

  if (q === 'timestamp' || q === 'unix time' || q === 'now timestamp') {
    const ts = Math.floor(now.getTime() / 1000).toString()
    return {
      kind: 'timestamp',
      display: ts,
      value: ts,
      actionLabelKey: 'action.copyTimestamp',
    }
  }

  const tomorrowMatch = q.match(/^tomorrow\s+(\d{1,2})\s*(am|pm)?$/)
  if (tomorrowMatch) {
    let hour = parseInt(tomorrowMatch[1], 10)
    const ampm = tomorrowMatch[2]
    if (ampm === 'pm' && hour < 12) hour += 12
    if (ampm === 'am' && hour === 12) hour = 0
    if (hour < 0 || hour > 23) return null
    const tomorrow = new Date(now)
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(hour, 0, 0, 0)
    return {
      kind: 'datetime',
      display: formatLocalDateTime(tomorrow),
      value: formatLocalDateTime(tomorrow),
      actionLabelKey: 'action.copyDateTime',
    }
  }

  const dateOffsetMatch = q.match(/^(\d{4}-\d{2}-\d{2})\s*([+-])\s*(\d+)\s*days?$/)
  if (dateOffsetMatch) {
    const baseDate = new Date(dateOffsetMatch[1] + 'T00:00:00')
    if (Number.isNaN(baseDate.getTime())) return null
    const sign = dateOffsetMatch[2] === '+' ? 1 : -1
    const days = parseInt(dateOffsetMatch[3], 10)
    baseDate.setDate(baseDate.getDate() + sign * days)
    return {
      kind: 'date',
      display: formatLocalDate(baseDate),
      value: formatLocalDate(baseDate),
      actionLabelKey: 'action.copyDate',
    }
  }

  const explicitTsMatch = q.match(/^timestamp\s+(\d+)$/)
  if (explicitTsMatch) {
    const parsed = parseTimestampForSuggestion(explicitTsMatch[1])
    if (!parsed) return null
    return parsed
  }

  if (/^\d{10}$/.test(q) || /^\d{13}$/.test(q)) {
    return parseTimestampForSuggestion(q)
  }

  return null
}

export function parseDateForTimestampSuggestions(value: string): ParsedResult[] {
  const trimmed = value.trim()
  if (!/\d{4}-\d{1,2}-\d{1,2}/.test(trimmed)) return []

  const date = parseCalendarInput(trimmed)
  if (Number.isNaN(date.getTime())) return []

  const year = parseTzSuffix(trimmed).offsetMinutes === undefined ? date.getFullYear() : date.getUTCFullYear()
  if (year < MIN_YEAR || year > MAX_YEAR) return []

  return [
    {
      kind: 'timestamp',
      display: `${formatTimestamp(date, 'ms')} ms`,
      value: formatTimestamp(date, 'ms'),
      actionLabelKey: 'action.copyTimestamp',
    },
    {
      kind: 'timestamp',
      display: `${formatTimestamp(date, 's')} s`,
      value: formatTimestamp(date, 's'),
      actionLabelKey: 'action.copyTimestamp',
    },
  ]
}

function parseTimestampForSuggestion(value: string): ParsedResult | null {
  const date = value.length === 10
    ? new Date(parseInt(value, 10) * 1000)
    : value.length === 13
      ? new Date(parseInt(value, 10))
      : null
  if (!date || Number.isNaN(date.getTime())) return null
  const year = date.getFullYear()
  if (year < MIN_YEAR || year > MAX_YEAR) return null
  // Offset belongs to this instant, including its local daylight-saving rule.
  // Keep millisecond input reversible instead of dropping invisible precision.
  const formatted = formatOffsetDateTime(date)
  const valueWithOffset = date.getMilliseconds()
    ? formatted.replace(/([+-]\d{2}:\d{2})$/, `.${pad(date.getMilliseconds(), 3)}$1`)
    : formatted
  return {
    kind: 'datetime',
    display: valueWithOffset,
    value: valueWithOffset,
    actionLabelKey: 'action.copyDateTime',
  }
}

export function convertTimestampText(text: string, params: Record<string, unknown>, inPlace: boolean): string {
  const overwrite = params.overwrite !== 'no'
  const showOriginal = inPlace && !overwrite
  const unit = (params.unit as 's' | 'ms') || 'ms'
  return text.split(/\r?\n/).map((line) => {
    const trimmed = line.trim()
    if (!trimmed) return ''

    const lowerTrimmed = trimmed.toLowerCase()
    if (lowerTrimmed === 'now' || lowerTrimmed.startsWith('now+') || lowerTrimmed.startsWith('now-') || lowerTrimmed.startsWith('now utc')) {
      const parsed = parseNowExpression(trimmed, new Date())
      if (parsed) {
        return showOriginal ? `${trimmed} -> ${parsed.value}` : parsed.value
      }
    }

    const { body, offsetMinutes } = parseTzSuffix(trimmed)
    const tsMs = tryParseTimestamp(body)

    try {
      if (body !== trimmed && offsetMinutes === undefined) throw new TimestampConversionError(trimmed)
      if (!Number.isNaN(tsMs)) {
        const result = formatOffsetDateTime(new Date(tsMs), offsetMinutes)
        return showOriginal ? `${trimmed} -> ${result}` : result
      }

      const date = parseCalendarInput(trimmed)
      if (Number.isNaN(date.getTime())) throw new TimestampConversionError(trimmed)
      const result = formatTimestamp(date, unit)
      return showOriginal ? `${trimmed} -> ${result}` : result
    } catch (error: unknown) {
      if (error instanceof TimestampConversionError) throw error
      throw new TimestampConversionError(trimmed)
    }
  }).join('\n')
}

export function convertForSurface(input: string, offsetToken: string): DateTimeConversionResult {
  const trimmed = input.trim()
  const selectedOffset = parseTimezoneToken(offsetToken)
  if (!trimmed || selectedOffset === null) return { ok: false }

  const nowParsed = parseNowExpression(trimmed, new Date())
  if (nowParsed) {
    const separatorIndex = nowParsed.value.indexOf(' | ')
    const date = new Date(Number(separatorIndex >= 0 ? nowParsed.value.slice(0, separatorIndex) : nowParsed.value))
    if (Number.isNaN(date.getTime())) return { ok: false }
    const formatted = separatorIndex >= 0 ? nowParsed.value.slice(separatorIndex + 3) : ''
    const explicitOffset = formatted.match(/([+-]\d{2}:\d{2})$/)?.[1]
    const offsetMinutes = explicitOffset ? parseTimezoneToken(explicitOffset) ?? selectedOffset : selectedOffset
    return {
      ok: true,
      value: {
        dateTime: formatOffsetDateTime(date, offsetMinutes),
        unixSeconds: formatTimestamp(date, 's'),
        unixMilliseconds: formatTimestamp(date, 'ms'),
        offsetLabel: formatOffsetLabel(offsetMinutes),
      },
    }
  }

  const parsedInput = parseTzSuffix(trimmed)
  if (parsedInput.body !== trimmed && parsedInput.offsetMinutes === undefined) return { ok: false }
  const offsetMinutes = parsedInput.offsetMinutes ?? selectedOffset
  const timestamp = tryParseTimestamp(parsedInput.body)
  let date: Date

  if (!Number.isNaN(timestamp)) {
    date = new Date(timestamp)
  } else {
    date = parseCalendarInput(trimmed, selectedOffset)
  }
  if (Number.isNaN(date.getTime())) return { ok: false }

  return {
    ok: true,
    value: {
      dateTime: formatOffsetDateTime(date, offsetMinutes),
      unixSeconds: formatTimestamp(date, 's'),
      unixMilliseconds: formatTimestamp(date, 'ms'),
      offsetLabel: formatOffsetLabel(offsetMinutes),
    },
  }
}
