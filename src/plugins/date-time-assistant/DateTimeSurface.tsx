import { useEffect, useMemo, useRef, useState } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, SurfaceHeaderField, SurfaceHeaderActions, SurfaceStatus, SurfaceError, ValueChip, RowList, TextInput, useShortcuts } from '@hiven/plugin-ui'
import './style.css'

export type DateTimeSnapshot = {
  dateTime: string
  unixSeconds: string
  unixMilliseconds: string
  offsetLabel: string
}

export type DateTimeConversionResult =
  | { ok: true; value: DateTimeSnapshot }
  | { ok: false }

type DateTimeSurfaceProps = PluginSurfaceProps & {
  defaultOffset: string
  convert: (input: string, offset: string) => DateTimeConversionResult
}

const REFERENCE_OFFSETS = ['UTC', 'UTC+08:00', 'UTC-05:00'] as const

function formatRelativeDelta(targetMs: number, nowMs: number, t: PluginSurfaceProps['t']): string {
  const diffSec = Math.round((targetMs - nowMs) / 1000)
  const abs = Math.abs(diffSec)
  if (abs < 2) return t('surface.relativeJustNow')
  const value = abs < 60
    ? t('surface.unitSecond', { count: abs })
    : abs < 3600
      ? t('surface.unitMinute', { count: Math.round(abs / 60) })
      : abs < 86400
        ? t('surface.unitHour', { count: Math.round(abs / 3600) })
        : t('surface.unitDay', { count: Math.round(abs / 86400) })
  return diffSec < 0 ? t('surface.relativeAgo', { value }) : t('surface.relativeFromNow', { value })
}

export function DateTimeSurface({ defaultOffset, host, initialText, t, convert }: DateTimeSurfaceProps) {
  const [input, setInput] = useState(initialText?.trim() || '')
  const [offset, setOffset] = useState(defaultOffset)
  const [selected, setSelected] = useState('datetime')
  const [tick, setTick] = useState(() => Date.now())
  const selectedRef = useRef(selected)
  const primary = useRef<HTMLButtonElement>(null)
  const offsetActionRef = useRef<HTMLSpanElement>(null)
  const isLiveNow = !input.trim()

  useEffect(() => {
    if (!isLiveNow) return
    const timer = window.setInterval(() => setTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [isLiveNow])

  const result = useMemo(
    () => convert(input.trim() || String(tick), offset),
    [convert, input, offset, tick],
  )

  const values = result.ok ? [
    { key: 'datetime', label: t('surface.dateTime'), description: `${t('surface.dateTime')} · ${result.value.offsetLabel}`, value: result.value.dateTime },
    { key: 'seconds', label: t('surface.unixSeconds'), description: `${t('surface.unixLabel')} · ${t('surface.secondsUnit')}`, value: result.value.unixSeconds },
    { key: 'milliseconds', label: t('surface.unixMilliseconds'), description: `${t('surface.unixLabel')} · ${t('surface.millisecondsUnit')}`, value: result.value.unixMilliseconds },
  ] : []

  const zoneStrip = useMemo(() => {
    if (!result.ok) return []
    return REFERENCE_OFFSETS.map((zone) => {
      const converted = convert(result.value.unixMilliseconds, zone)
      if (!converted.ok) return null
      const timePart = converted.value.dateTime.split(' ')[1] ?? converted.value.dateTime
      return { zone, time: timePart }
    }).filter((entry): entry is { zone: (typeof REFERENCE_OFFSETS)[number]; time: string } => entry !== null)
  }, [convert, result])

  const relativeText = useMemo(() => {
    if (!result.ok || isLiveNow) return ''
    const ms = Number(result.value.unixMilliseconds)
    if (!Number.isFinite(ms)) return ''
    return formatRelativeDelta(ms, tick, t)
  }, [isLiveNow, result, t, tick])

  const select = (id: string) => { selectedRef.current = id; setSelected(id) }
  const move = (step: number) => {
    const index = Math.max(0, values.findIndex(item => item.key === selectedRef.current))
    const next = values[Math.max(0, Math.min(values.length - 1, index + step))]
    if (next) select(next.key)
  }
  const value = () => values.find(item => item.key === selectedRef.current)?.value ?? ''
  const keys = useShortcuts({
    arrowdown: () => move(1),
    arrowup: () => move(-1),
    tab: () => offsetActionRef.current?.querySelector<HTMLButtonElement>('[data-value-chip]')?.click(),
  })
  return <section className="date-time-surface" aria-label={t('surface.title')} {...keys.handlers}>
    <SurfaceHeaderField><TextInput data-command-input value={input} onChange={event => setInput(event.target.value)} aria-label={t('surface.input')}
      placeholder={t('surface.nowValue')} autoFocus data-plugin-surface-autofocus="sticky" autoComplete="off" spellCheck={false} /></SurfaceHeaderField>
    <SurfaceHeaderActions><span ref={offsetActionRef} style={{ display: 'contents' }}><ValueChip hideLabel label={t('surface.offset')} value={offset} custom="text"
      options={['UTC','UTC+08:00','UTC+09:00','UTC-05:00'].map(value => ({ value, label: value }))}
      onChange={value => setOffset(String(value))} onPreview={value => setOffset(String(value))} /></span></SurfaceHeaderActions>
    <SurfaceError>{!result.ok && t('surface.invalid')}</SurfaceError>
    <div className="date-time-body" data-command-content>
      <RowList label={t('surface.results')} items={values.map(item => ({ id: item.key, title: item.value, description: item.description }))}
        selectedId={selected} onSelect={select} onActivate={id => { select(id); primary.current?.click() }} />
      {result.ok && (
        <div className="date-time-meta">
          <span className="date-time-relative">
            {isLiveNow ? t('surface.liveClock') : relativeText}
          </span>
          <div className="date-time-zones">
            {zoneStrip.map((item) => (
              <span key={item.zone} className="date-time-zone-pill">
                <small>{item.zone}</small>
                <code>{item.time}</code>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
    <SurfaceStatus>{values.find(item => item.key === selected)?.label}</SurfaceStatus>
    {host.OutputActions && <ActionBar><host.OutputActions primaryRef={primary} text={value} disabled={!result.ok} /></ActionBar>}
  </section>
}
