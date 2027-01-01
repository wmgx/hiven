import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { LAUNCHER_BLUR_RETAIN_MS } from '../launcher/launcherSessionRetention'

/** Runs `onExpire` once a hidden page has been away as long as the launcher keeps its own search. */
export function usePluginPageExpiry(instanceId: string | null, onHidden: () => void, onExpire: () => void) {
  const latest = useRef({ onHidden, onExpire })
  useEffect(() => { latest.current = { onHidden, onExpire } })
  useEffect(() => {
    if (!instanceId) return
    let disposed = false
    let timer: number | undefined
    let unlisten: (() => void) | undefined
    type Mutation = { type?: string; id?: string; state?: string; surface?: { id?: string; state?: string } }
    void import('@tauri-apps/api/event')
      .then(({ listen }) => listen<Mutation>('hiven://surface-registry-sync', ({ payload }) => {
        const id = payload?.surface?.id ?? payload?.id
        const state = payload?.surface?.state ?? payload?.state
        if (disposed || id !== instanceId) return
        if (state === 'hidden') {
          latest.current.onHidden()
          window.clearTimeout(timer)
          timer = window.setTimeout(() => latest.current.onExpire(), LAUNCHER_BLUR_RETAIN_MS)
        } else if (state === 'visible') window.clearTimeout(timer)
      }))
      .then((stop) => { if (disposed) stop(); else unlisten = stop })
      .catch((error) => console.warn('[hiven] Could not observe the plugin page window:', error))
    return () => { disposed = true; window.clearTimeout(timer); unlisten?.() }
  }, [instanceId])
}

/** ⌘D lifts the page off the launcher for a moment, so it reads as its own window. */
export function useLiftOnKeep(frameRef: RefObject<HTMLElement | null>) {
  return useCallback(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    // The 12px gutter leaves room to grow without being clipped by the window.
    frameRef.current?.animate([
      { transform: 'none', easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
      { transform: 'translateY(-4px) scale(1.02)', offset: 0.4, easing: 'cubic-bezier(0.77, 0, 0.175, 1)' },
      { transform: 'none' },
    ], { duration: 320 })
  }, [frameRef])
}

/** The window stays see-through until the page has drawn: WebKit draws nothing while hidden. */
export function useReportFirstFrame() {
  useEffect(() => {
    const report = () => {
      // The callback runs just before its frame is drawn, the next task after it. Do not
      // wait for a second frame: WebKit can hold it back for ~500ms in a window just shown.
      requestAnimationFrame(() => window.setTimeout(() => {
        void invoke('plugin_page_painted').catch((error) => console.warn('[hiven] Could not report the first frame:', error))
      }, 0))
    }
    window.addEventListener('hiven:report-first-frame', report)
    return () => window.removeEventListener('hiven:report-first-frame', report)
  }, [])
}
