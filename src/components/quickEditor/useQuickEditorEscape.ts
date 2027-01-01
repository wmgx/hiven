import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuickEditorStore } from '../../workspace/quickEditor/quickEditorStore'
import { useAppStore } from '../../store'
import { runLauncherEscapeInterceptor, useLauncherEscapeInterceptor } from '../launcher/launcherEscapeInterceptor'
import { isQuickEditorDetachedWindow } from '../../workspace/windowManager/quickEditorWindow'
import { hasOpenHostOverlay } from '../../utils/localEscapeLayer'
import { isShortcutRecordingLeaseActive } from '../../hotkeys/pageReload'
import { quickEditorImperative } from './quickEditorImperative'

const EXIT_HINT_DURATION_MS = 1500

/**
 * Quick Editor two-stage escape:
 * - command overlay open → delegate to overlay's registered handler
 * - first Escape → show a hint only; Monaco still receives the key
 * - second Escape within the hint window → run the host-provided exit action
 *
 * Registered via the launcher escape interceptor in the surface host, and via
 * a window capture listener in the detached window (no host escape chain).
 */
export function useQuickEditorEscape(onExit: () => void) {
  const [exitHintVisible, setExitHintVisible] = useState(false)
  const hintTimerRef = useRef<number | null>(null)
  const onExitRef = useRef(onExit)

  useEffect(() => {
    onExitRef.current = onExit
  }, [onExit])

  const clearHint = useCallback(() => {
    if (hintTimerRef.current != null) window.clearTimeout(hintTimerRef.current)
    hintTimerRef.current = null
    setExitHintVisible(false)
  }, [])

  useEffect(() => () => clearHint(), [clearHint])

  const detached = isQuickEditorDetachedWindow()

  const handleEscape = useCallback((event: KeyboardEvent): boolean => {
    if (event.key !== 'Escape' || event.repeat || event.isComposing || event.keyCode === 229) return false
    if (hasOpenHostOverlay(event) || isShortcutRecordingLeaseActive()) return true
    if (quickEditorImperative.handleVersionHistoryEscape(event)) {
      clearHint()
      return true
    }
    const state = useQuickEditorStore.getState()
    if (state.pendingVersionRestore) {
      event.preventDefault()
      event.stopPropagation()
      clearHint()
      state.cancelExternalVersionRestore(state.pendingVersionRestore)
      return true
    }
    if (state.pendingPaneClose) {
      event.preventDefault()
      event.stopPropagation()
      clearHint()
      state.cancelPaneClose(state.pendingPaneClose)
      return true
    }
    if (useAppStore.getState().quickEditorCommandOpen) {
      if (detached && runLauncherEscapeInterceptor(event)) return true
      return quickEditorImperative.handleOverlayEscape(event)
    }
    if (hintTimerRef.current != null) {
      event.preventDefault()
      event.stopPropagation()
      clearHint()
      onExitRef.current()
      return true
    }
    setExitHintVisible(true)
    hintTimerRef.current = window.setTimeout(() => {
      hintTimerRef.current = null
      setExitHintVisible(false)
    }, EXIT_HINT_DURATION_MS)
    return true
  }, [clearHint, detached])

  useLauncherEscapeInterceptor(detached ? null : handleEscape)

  useEffect(() => {
    if (!detached) return
    const listener = (event: KeyboardEvent) => {
      handleEscape(event)
    }
    window.addEventListener('keydown', listener, true)
    return () => window.removeEventListener('keydown', listener, true)
  }, [detached, handleEscape])

  return { exitHintVisible }
}
