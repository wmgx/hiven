/**
 * hiven - Toast Container
 * Renders ephemeral toast notifications at the bottom-right.
 */

import { useEffect, useRef, useState } from 'react'
import { AlertCircle, AlertTriangle, Check, Copy, Info, X } from 'lucide-react'
import { useAppStore } from '../../store'
import { translate } from '../../i18n'
import { writeClipboardText } from '../../workspace/pluginClipboard'
import { requestToastControl } from '../../workspace/toastRouting'
import { dismissToast, showToast, useToastStore, type ToastItem, type ToastLevel } from '../../workspace/toast'

const levelIconColors: Record<ToastLevel, string> = {
  info: 'var(--primary-text)',
  success: 'var(--success-text)',
  error: 'var(--destructive-text)',
  warning: 'var(--warning-text)',
}

const SUPPRESS_TOAST_WINDOW =
  typeof window !== 'undefined' && ['launcher', 'plugin-surface'].includes(new URLSearchParams(window.location.search).get('window') ?? '')

function ToastLevelIcon({ level }: { level: ToastLevel }) {
  if (level === 'success') return <Check size={14} strokeWidth={2.2} />
  if (level === 'info') return <Info size={14} strokeWidth={2} />
  if (level === 'warning') return <AlertTriangle size={14} strokeWidth={2} />
  return <AlertCircle size={14} strokeWidth={2} />
}

const EXIT_MS = 150

type RenderedToast = ToastItem & { phase: 'enter' | 'shown' | 'exit' }

function reconcileRenderedToasts(prev: RenderedToast[], storeToasts: readonly ToastItem[]): RenderedToast[] {
  const storeIds = new Set(storeToasts.map((t) => t.id))
  const prevById = new Map(prev.map((t) => [t.id, t]))
  const next: RenderedToast[] = []

  for (const toast of storeToasts) {
    const existing = prevById.get(toast.id)
    if (existing && existing.phase !== 'exit') {
      next.push({ ...toast, phase: existing.phase === 'enter' ? existing.phase : 'shown' })
    } else if (!existing) {
      next.push({ ...toast, phase: 'enter' })
    }
  }

  // Keep exiting items that left the store until exit animation ends
  for (const item of prev) {
    if (!storeIds.has(item.id) && item.phase !== 'exit') {
      next.push({ ...item, phase: 'exit' })
    } else if (!storeIds.has(item.id) && item.phase === 'exit') {
      next.push(item)
    }
  }

  return next
}

export function ToastContainer() {
  const storeToasts = useToastStore((s) => s.toasts)
  const locale = useAppStore((s) => s.locale)
  const [prevStoreToasts, setPrevStoreToasts] = useState(storeToasts)
  const [items, setItems] = useState<RenderedToast[]>(() => reconcileRenderedToasts([], storeToasts))
  const timersRef = useRef<Map<string, number>>(new Map())

  if (prevStoreToasts !== storeToasts) {
    setPrevStoreToasts(storeToasts)
    setItems((prev) => reconcileRenderedToasts(prev, storeToasts))
  }

  // Promote enter → shown on next frame
  useEffect(() => {
    const entering = items.filter((t) => t.phase === 'enter')
    if (entering.length === 0) return
    const raf = requestAnimationFrame(() => {
      setItems((prev) =>
        prev.map((t) => (t.phase === 'enter' ? { ...t, phase: 'shown' } : t)),
      )
    })
    return () => cancelAnimationFrame(raf)
  }, [items])

  // Drop finished exits
  useEffect(() => {
    for (const item of items) {
      if (item.phase !== 'exit') continue
      if (timersRef.current.has(item.id)) continue
      const timer = window.setTimeout(() => {
        timersRef.current.delete(item.id)
        setItems((prev) => prev.filter((t) => t.id !== item.id))
      }, EXIT_MS)
      timersRef.current.set(item.id, timer)
    }
  }, [items])

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) window.clearTimeout(timer)
    timersRef.current.clear()
  }, [])

  function requestRemove(id: string) {
    setItems((prev) =>
      prev.map((t) => (t.id === id ? { ...t, phase: 'exit' } : t)),
    )
    window.setTimeout(() => dismissToast(id), EXIT_MS)
  }

  const launcherOpen = useAppStore(s => s.globalLauncherOpen)
  if (items.length === 0 || launcherOpen || SUPPRESS_TOAST_WINDOW) return null

  return (
    <div className="fixed bottom-12 right-4 z-(--z-toast) flex flex-col gap-2 pointer-events-none">
      {items.map((toast) => {
        const controls = toast.notify?.controls
        const iconColor = levelIconColors[toast.level]
        const phaseClass =
          toast.phase === 'shown' ? ' is-visible' : toast.phase === 'exit' ? ' is-exiting' : ''
        return (
          <div
            key={toast.id}
            className={`hiven-toast pointer-events-auto px-3 py-2 rounded-lg text-xs max-w-[340px] flex items-center gap-2.5 bg-popover text-popover-foreground border border-border shadow-(--shadow-toast)${phaseClass}`}
          >
            <span className="shrink-0 inline-flex items-center" style={{ color: iconColor }} aria-hidden>
              <ToastLevelIcon level={toast.level} />
            </span>
            <span className="flex-1 min-w-0 select-text leading-snug">
              <span className="font-medium block truncate">{toast.message}</span>
              {toast.notify?.detail && <span className="block text-muted-foreground truncate mt-0.5">{toast.notify.detail}</span>}
            </span>
            {toast.action && (
              <button
                type="button"
                className="font-medium text-primary underline underline-offset-2 shrink-0 hover:opacity-80 cursor-pointer"
                onClick={() => {
                  toast.action!.onClick()
                  requestRemove(toast.id)
                }}
              >
                {toast.action.label}
              </button>
            )}
            {!controls && toast.level === 'error' && <button
              type="button"
              className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
              title={translate(locale, 'palette', 'copy')}
              aria-label={translate(locale, 'palette', 'copy')}
              onClick={() => void writeClipboardText(toast.message).catch(() => {
                showToast(translate(locale, 'workspace', 'paste.clipboardWriteFailed'), 'error')
              })}
            >
              <Copy size={13} strokeWidth={1.8} />
            </button>}
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
              title={controls ? translate(locale, 'hud', 'queue.cancel') : translate(locale, 'workspace', 'close')}
              aria-label={controls ? translate(locale, 'hud', 'queue.cancel') : translate(locale, 'workspace', 'close')}
              onClick={() => controls ? requestToastControl(toast.id, controls.owner, 'cancel') : requestRemove(toast.id)}
            >
              <X size={13} strokeWidth={1.8} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
