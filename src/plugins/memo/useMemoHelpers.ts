import type { RefObject } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { useLocalEscapeLayer } from '@hiven/plugin-ui'

export type Host = PluginSurfaceProps['host']
export type T = PluginSurfaceProps['t']

export function notifyMemo(
  host: Host,
  message: string,
  level: 'info' | 'success' | 'warning' | 'error' = 'info',
  action?: { label: string; run: () => void | Promise<void> },
) {
  if (host.notify?.toast) {
    void host.notify.toast({ level: level === 'warning' ? 'info' : level, message, action })
    return
  }
  host.showToast(message, level, action ? { action: { label: action.label, onClick: () => void action.run() } } : undefined)
}

/** Every copy says what it copied: a field, a cell, a paragraph or the whole record. */
export function useCopy(host: Host, t: T) {
  return async (text: string, scope: string) => {
    try {
      await host.clipboard.writeText(text)
      notifyMemo(host, t('toast.copied', { scope }), 'success')
    } catch {
      notifyMemo(host, t('toast.copyFailed'), 'error')
      throw new Error('copy failed')
    }
  }
}

/** Esc inside the plugin goes back one step; the host only sees it on the first page. */
export function useBackLayer(host: Host, refs: Array<RefObject<HTMLElement | null>>, composingRef: RefObject<boolean>, open: boolean, onBack: () => void) {
  // One layer per element that can hold focus (the body and the header field).
  useLocalEscapeLayer({ open, triggerRef: refs[0], popupRef: refs[0], owner: host.deliveryFeedbackOwner, composingRef, onDismiss: onBack })
  useLocalEscapeLayer({ open: open && refs.length > 1, triggerRef: refs[1] ?? refs[0], popupRef: refs[1] ?? refs[0], owner: host.deliveryFeedbackOwner, composingRef, onDismiss: onBack })
}
