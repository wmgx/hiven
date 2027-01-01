import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { X } from 'lucide-react'
import type { GlobalPinnedLauncherDoubleModifier } from '../store'
import { useAppStore } from '../store'
import { translate } from '../i18n'
import {
  claimShortcutRecordingLease,
  type ShortcutRecordingClaim,
  type ShortcutRecordingLease,
} from '../hotkeys/pageReload'

export type ShortcutRecorderValue =
  | { kind: 'accelerator'; accelerator: string }
  | { kind: 'double-modifier'; modifier: GlobalPinnedLauncherDoubleModifier }
  | { kind: 'disabled' }

type LastModifierTap = { modifier: GlobalPinnedLauncherDoubleModifier; time: number }

type ShortcutRecorderProps = {
  value: ShortcutRecorderValue
  allowDoubleModifier?: boolean
  autoStart?: boolean
  emptyLabel?: string
  status?: ReactNode
  hint?: ReactNode
  onRecord: (value: Exclude<ShortcutRecorderValue, { kind: 'disabled' }>) => void
  onClear?: () => void
  onCancel?: () => void
  clearLabel?: string
}

type HotkeyPlatformLabels = {
  isMac: boolean
  command: string
  meta: string
  option: string
}

export function ShortcutRecorder({
  value,
  allowDoubleModifier = false,
  autoStart = false,
  emptyLabel,
  status,
  hint,
  onRecord,
  onClear,
  onCancel,
  clearLabel,
}: ShortcutRecorderProps) {
  const locale = useAppStore((s) => s.locale)
  const [isArming, setIsArming] = useState(() => autoStart)
  const [isRecording, setIsRecording] = useState(false)
  const [prevAutoStart, setPrevAutoStart] = useState(autoStart)
  const [pendingModifier, setPendingModifier] = useState<GlobalPinnedLauncherDoubleModifier | null>(null)
  const [error, setError] = useState('')
  if (autoStart !== prevAutoStart) {
    setPrevAutoStart(autoStart)
    if (autoStart && !isArming && !isRecording) {
      setError('')
      setIsArming(true)
    }
  }
  const lastModifierTapRef = useRef<LastModifierTap | null>(null)
  const recorderRef = useRef<HTMLButtonElement>(null)
  const claimRef = useRef<ShortcutRecordingClaim | null>(null)
  const leaseRef = useRef<ShortcutRecordingLease | null>(null)
  const recordingGenerationRef = useRef(0)
  const platformLabels = useMemo(() => getHotkeyPlatformLabels(), [])
  const recordingLabel = pendingModifier
    ? doubleModifierLabel(pendingModifier, locale, platformLabels)
    : translate(locale, 'settings', 'hotkeyRecording')
  const recordError = translate(locale, 'settings', 'hotkeyRecordError')
  const disabledLabel = translate(locale, 'settings', 'hotkeyDisabled')

  const displayValue = isArming || isRecording
    ? recordingLabel
    : formatShortcutRecorderValueLabel(value, locale, platformLabels, emptyLabel ?? disabledLabel)

  const onCancelRef = useRef(onCancel)
  useLayoutEffect(() => {
    onCancelRef.current = onCancel
  })

  const stopRecording = useCallback((cancelled = false) => {
    recordingGenerationRef.current += 1
    claimRef.current?.cancel()
    claimRef.current = null
    leaseRef.current?.release()
    leaseRef.current = null
    setIsArming(false)
    setIsRecording(false)
    setPendingModifier(null)
    setError('')
    if (cancelled) onCancelRef.current?.()
  }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const raw = event as unknown as { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean } }
    if (raw.nativeEvent?.isComposing || raw.isComposing || raw.keyCode === 229) return
    if (isArming) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') stopRecording(true)
      return
    }
    if (!isRecording) return
    event.preventDefault()
    event.stopPropagation()

    if (event.key === 'Escape') {
      stopRecording(true)
      return
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
      stopRecording()
      if (onClear) onClear()
      return
    }

    const recordedShortcut = eventToShortcutRecorderValue(event, lastModifierTapRef.current, allowDoubleModifier)
    lastModifierTapRef.current = recordedShortcut.lastModifierTap
    setPendingModifier(recordedShortcut.lastModifierTap?.modifier ?? null)
    if (!recordedShortcut.shortcut) {
      setError(isModifierKey(event.key) ? '' : recordError)
      return
    }
    stopRecording()
    onRecord(recordedShortcut.shortcut)
  }

  const handleKeyDownRef = useRef(handleKeyDown)
  useLayoutEffect(() => {
    handleKeyDownRef.current = handleKeyDown
  })

  useEffect(() => {
    if (!isArming && !isRecording) return
    const intercept = (event: globalThis.KeyboardEvent) => {
      event.stopImmediatePropagation()
      handleKeyDownRef.current(event as unknown as KeyboardEvent<HTMLButtonElement>)
    }
    window.addEventListener('keydown', intercept, true)
    return () => window.removeEventListener('keydown', intercept, true)
  }, [isArming, isRecording])

  useEffect(() => {
    if (!isRecording) return
    const timer = window.setTimeout(() => {
      stopRecording()
    }, 10_000)
    return () => {
      window.clearTimeout(timer)
    }
  }, [isRecording, stopRecording])

  useEffect(() => {
    const stop = () => stopRecording()
    window.addEventListener('pagehide', stop)
    window.addEventListener('blur', stop)
    return () => {
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('blur', stop)
      stop()
    }
  }, [stopRecording])

  const acquireRecordingLease = () => {
    lastModifierTapRef.current = null
    const generation = ++recordingGenerationRef.current
    const claim = claimShortcutRecordingLease()
    claimRef.current = claim
    void claim.acquired.then((lease) => {
      if (recordingGenerationRef.current !== generation || claimRef.current !== claim) {
        lease?.release()
        return
      }
      claimRef.current = null
      setIsArming(false)
      if (!lease) return
      leaseRef.current = lease
      setIsRecording(true)
      requestAnimationFrame(() => recorderRef.current?.focus())
    }).catch(() => {
      if (recordingGenerationRef.current !== generation || claimRef.current !== claim) return
      claim.cancel()
      claimRef.current = null
      setIsArming(false)
      setError(recordError)
    })
  }

  const startRecording = () => {
    if (isArming || isRecording) return
    setError('')
    setIsArming(true)
    acquireRecordingLease()
  }

  useEffect(() => {
    if (!autoStart || claimRef.current || leaseRef.current) return
    acquireRecordingLease()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart])

  const handleBlur = () => {
    if (isArming || isRecording) stopRecording(true)
  }

  const showClear = value.kind !== 'disabled' && Boolean(onClear) && !isArming && !isRecording
  const resolvedClearLabel = clearLabel ?? translate(locale, 'settings', 'hotkeyClear')
  const recordingHint = isRecording ? translate(locale, 'settings', 'hotkeyRecordingHint') : null

  return (
    <div className="shortcut-recorder">
      <div className="shortcut-recorder-control">
        <button
          ref={recorderRef}
          type="button"
          className={`shortcut-recorder-display${isArming || isRecording ? ' is-recording' : ''}${value.kind === 'disabled' && !isArming && !isRecording ? ' is-disabled' : ''}`}
          onClick={startRecording}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          title={translate(locale, 'settings', 'hotkeyRecordHint')}
        >
          {displayValue}
        </button>
        {showClear && (
          <button
            type="button"
            className="shortcut-recorder-clear"
            onClick={() => onClear?.()}
            aria-label={resolvedClearLabel}
            title={resolvedClearLabel}
          >
            <X size={12} strokeWidth={2} />
          </button>
        )}
      </div>
      {(error || status) && (
        <span className={`shortcut-recorder-status ${error ? 'is-error' : ''}`}>
          {error || status}
        </span>
      )}
      {(recordingHint || hint) && <span className="shortcut-recorder-hint">{recordingHint || hint}</span>}
    </div>
  )
}

function eventToShortcutRecorderValue(
  event: KeyboardEvent<HTMLElement>,
  lastModifierTap: LastModifierTap | null,
  allowDoubleModifier: boolean,
): { shortcut: Exclude<ShortcutRecorderValue, { kind: 'disabled' }> | null; lastModifierTap: LastModifierTap | null } {
  const now = Date.now()
  if (isModifierKey(event.key)) {
    if (!allowDoubleModifier) return { shortcut: null, lastModifierTap: null }
    const modifier =
      event.key === 'Meta' ? 'Command' :
      event.key === 'Control' && !isMacPlatform() ? 'Command' :
      event.key === 'Shift' ? 'Shift' :
      event.key === 'Alt' ? 'Option' :
      null
    if (!modifier || event.repeat) return { shortcut: null, lastModifierTap }
    if (lastModifierTap?.modifier === modifier && now - lastModifierTap.time <= 500) {
      return {
        shortcut: { kind: 'double-modifier', modifier },
        lastModifierTap: null,
      }
    }
    return {
      shortcut: null,
      lastModifierTap: { modifier, time: now },
    }
  }

  return {
    shortcut: eventToAccelerator(event),
    lastModifierTap: null,
  }
}

function getHotkeyPlatformLabels(): HotkeyPlatformLabels {
  const isMac = isMacPlatform()
  return {
    isMac,
    command: isMac ? 'Cmd' : 'Ctrl',
    // Tauri's Cmd/Command accelerator always means the physical Meta key.
    // The native double-Command detector uses Ctrl on non-macOS instead.
    meta: isMac ? 'Cmd' : /Win/i.test(platformIdentity()) ? 'Win' : 'Super',
    option: isMac ? 'Option' : 'Alt',
  }
}

function doubleModifierLabel(
  modifier: GlobalPinnedLauncherDoubleModifier,
  locale: 'zh' | 'en',
  platformLabels = getHotkeyPlatformLabels(),
): string {
  return translate(locale, 'settings', 'hotkeyDoubleModifier', {
    modifier: modifierLabel(modifier, platformLabels),
  })
}

function formatShortcutRecorderValueLabel(
  value: ShortcutRecorderValue,
  locale: 'zh' | 'en',
  platformLabels = getHotkeyPlatformLabels(),
  disabledLabel = translate(locale, 'settings', 'hotkeyDisabled'),
): string {
  if (value.kind === 'accelerator') return formatAcceleratorLabel(value.accelerator, platformLabels)
  if (value.kind === 'double-modifier') return doubleModifierLabel(value.modifier, locale, platformLabels)
  return disabledLabel
}

function keyFromPhysicalCode(code: string | undefined): string | null {
  if (!code) return null
  if (code === 'Space') return 'Space'
  if (/^Key([A-Z])$/.test(code)) return code.slice(3)
  if (/^Digit([0-9])$/.test(code)) return code.slice(5)
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code
  if (code.startsWith('Arrow')) return code.slice(5)
  const punctuation: Record<string, string> = {
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backquote: '`',
    Tab: 'Tab',
    Enter: 'Enter',
  }
  return punctuation[code] ?? null
}

function eventToAccelerator(event: KeyboardEvent<HTMLElement>): Exclude<ShortcutRecorderValue, { kind: 'disabled' | 'double-modifier' }> | null {
  // Prefer physical key code so Option+Key on macOS (which emits dead/diacritic chars
  // like '≈', 'ç', '\u00A0' in event.key) records the real physical shortcut.
  const key = keyFromPhysicalCode(event.code) ?? normalizeKey(event.key)

  const hasModifier = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey
  if (!key || !hasModifier) return null

  const parts: string[] = []
  if (event.metaKey) parts.push('Cmd')
  if (event.ctrlKey) parts.push('Ctrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  parts.push(key)
  return { kind: 'accelerator', accelerator: parts.join('+') }
}

function normalizeKey(key: string): string | null {
  if (isModifierKey(key)) return null
  if (key === ' ' || key === 'Space' || key === '\u00A0') return 'Space'
  if (key.length === 1) return key.toUpperCase()
  if (key.startsWith('Arrow')) return key.replace('Arrow', '')
  return key
}

function isModifierKey(key: string): boolean {
  return key === 'Meta' || key === 'Control' || key === 'Alt' || key === 'Shift'
}

function isMacPlatform(): boolean {
  return /Mac|iPhone|iPad|iPod/i.test(platformIdentity())
}

function platformIdentity(): string {
  const nav = typeof navigator === 'undefined' ? undefined : navigator
  const platform = nav?.platform || ''
  const userAgent = nav?.userAgent || ''
  const userAgentDataPlatform = (nav as Navigator & { userAgentData?: { platform?: string } } | undefined)?.userAgentData?.platform || ''
  return `${platform} ${userAgentDataPlatform} ${userAgent}`
}

function modifierLabel(modifier: GlobalPinnedLauncherDoubleModifier, platformLabels: HotkeyPlatformLabels): string {
  if (modifier === 'Shift') return 'Shift'
  if (modifier === 'Option') return platformLabels.option
  return platformLabels.command
}

function formatAcceleratorLabel(accelerator: string, platformLabels: HotkeyPlatformLabels): string {
  return accelerator
    .replace(/\b(?:CmdOrCtrl|CommandOrControl)\b/gi, platformLabels.command)
    .replace(/\b(?:Cmd|Command|Meta|Super)\b/gi, platformLabels.meta)
    .replace(/\bControl\b/gi, 'Ctrl')
    .replace(/\b(?:Alt|Option)\b/gi, platformLabels.option)
}
