/** Background-owned in-memory delivery; round policy belongs to the provider. */
import type { PasteQueueStatus, PluginBackgroundPasteQueue } from '../workspace/pluginTypes'
import { createClipboardPasteQueue, validateQueueSnapshots } from '../workspace/pasteQueue/clipboardPasteQueue'
import { registerHotkeyReloadParticipant } from '../hotkeys/pageReload'
import { createSerialTaskQueue, normalizeTauriAccelerator, shortcutIdentity } from '../hotkeys/shared'
import { useAppStore } from '../store'
import { translate } from '../i18n'
import { isLauncherNativeRuntime } from './bundledSurfaces'
import { trackBehavior } from '../workspace/telemetry'
import { dismissToast, showToast } from '../workspace/toast'
import { setStatusControls } from '../workspace/toastRouting'

const PASTE_QUEUE_STATUS_TOAST_ID = 'hiven-paste-queue-status'
let lastPublishedPhase: PasteQueueStatus['phase'] = 'idle'
let lastPublishedTotal = 0

let owner: symbol | undefined
let sessionId = ''
let revision = 0
const listeners = new Set<(status: PasteQueueStatus) => void>()
let syncShortcut = () => {}
const queue = createClipboardPasteQueue({
  owner: { isCurrent: () => !!owner },
  deliver: async ({ snapshot, signal, isCurrent }) => {
    const { invoke } = await import('@tauri-apps/api/core')
    let attemptId: string | undefined
    const cancel = () => { if (attemptId) void invoke('cancel_paste_attempt', { attemptId }).catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (!isCurrent()) return { ok: false }
      attemptId = await invoke<string>('begin_history_queue_paste')
      if (!isCurrent()) return { ok: false }
      await invoke('paste_history_queue_text', { attemptId, text: snapshot.text })
      trackBehavior('paste_queue.deliver', { status: 'delivered' })
      return { ok: isCurrent() }
    } catch (error) {
      // Native errors are fixed reason codes (QueueTargetError, …); anything else is "other".
      const reason = /^Queue[A-Za-z]+Error$/.test(String(error)) ? String(error) : 'other'
      trackBehavior('paste_queue.deliver', { status: 'failed', reason })
      return { ok: false }
    }
    finally { signal.removeEventListener('abort', cancel); cancel() }
  },
})
const status = (): PasteQueueStatus => {
  const state = queue.getSnapshot()
  return { sessionId, version: revision, phase: state.phase, busy: state.busy, total: state.total, completed: state.completed, remaining: state.remaining, currentId: state.current?.id ?? null }
}
export function getPasteQueueDebugSnapshot() {
  const { phase, busy, total, completed, remaining } = queue.getSnapshot()
  return { phase, busy, total, completed, remaining }
}
function publish() {
  revision += 1
  const current = status()
  const locale = useAppStore.getState().locale
  const shortcut = useAppStore.getState().settings.pasteQueueShortcut
  const shortcutLabel = shortcut.kind === 'accelerator' ? shortcut.accelerator : ''
  const showQueueHud = current.remaining > 0 && (current.total >= 2 || current.completed > 0) && (current.phase === 'ready' || current.phase === 'failed' || current.busy)
  if (showQueueHud) {
    const detail = current.completed > 0
      ? undefined
      : shortcutLabel
        ? translate(locale, 'hud', 'queue.copied', { count: current.total, shortcut: shortcutLabel })
        : translate(locale, 'hud', 'queue.copiedNoShortcut', { count: current.total })
    setStatusControls(PASTE_QUEUE_STATUS_TOAST_ID, { cancel: () => queue.cancel() })
    showToast(translate(locale, 'hud', 'queue.title'), current.phase === 'failed' ? 'error' : 'info', {
      id: PASTE_QUEUE_STATUS_TOAST_ID,
      persistent: true,
      progress: current.completed > 0 ? { completed: current.completed, total: current.total } : undefined,
      notify: {
        slot: 'status',
        detail: current.phase === 'failed' ? translate(locale, 'hud', 'queue.failed') : detail,
        controls: { owner: 'launcher' },
      },
      action: { label: translate(locale, 'hud', 'queue.cancel'), onClick: () => queue.cancel() },
    })
  } else {
    dismissToast(PASTE_QUEUE_STATUS_TOAST_ID)
    if (current.phase === 'completed' && lastPublishedPhase !== 'completed' && lastPublishedTotal > 0) {
      showToast(translate(locale, 'hud', 'queue.complete'), 'success', {
        durationMs: 2200,
        notify: { slot: 'flash' },
      })
    }
  }
  lastPublishedPhase = current.phase
  lastPublishedTotal = current.total
  for (const listener of listeners) listener(current)
}
queue.subscribe(publish)

export function createBackgroundPasteQueue(signal: AbortSignal, isCurrent: () => boolean): PluginBackgroundPasteQueue | undefined {
  if (!isLauncherNativeRuntime() || window.__HIVEN_WEB_NATIVE_BRIDGE__ || !/Mac/i.test(navigator.platform)) return undefined
  const token = Symbol()
  const ownedListeners = new Set<(status: PasteQueueStatus) => void>()
  const check = () => { if (signal.aborted || !isCurrent() || owner !== token) throw new Error('QueueUnavailableError') }
  const dispose = () => {
    if (owner === token) { queue.cancel(); owner = undefined; syncShortcut() }
    for (const listener of ownedListeners) listeners.delete(listener)
    ownedListeners.clear()
  }
  signal.addEventListener('abort', dispose, { once: true })
  return {
    setRound(id, snapshots) {
      check()
      if (typeof id !== 'string' || !id || id.length > 160) throw new Error('QueueSnapshotError')
      const validated = validateQueueSnapshots(snapshots)
      if (sessionId === id) queue.appendRound(validated)
      else { sessionId = id; queue.replace(validated) }
    },
    clear() { if (owner === token) queue.cancel() },
    subscribe(listener) {
      if (signal.aborted || !isCurrent() || (owner && owner !== token)) throw new Error('QueueUnavailableError')
      owner = token
      ownedListeners.add(listener); listeners.add(listener)
      syncShortcut()
      return () => {
        ownedListeners.delete(listener); listeners.delete(listener)
        if (!ownedListeners.size) dispose()
      }
    },
  }
}

export function installPasteQueueHost(): () => void {
  if (!isLauncherNativeRuntime() || !/Mac/i.test(navigator.platform)) return () => {}
  let alive = true
  let paused = false
  let registered = ''
  let generation = 0
  const enqueue = createSerialTaskQueue()
  let lastLane: Promise<void> = Promise.resolve()
  const identity = () => {
    const shortcut = useAppStore.getState().settings.pasteQueueShortcut
    return shortcut.kind === 'accelerator' ? normalizeTauriAccelerator(shortcut.accelerator) : ''
  }
  const sync = () => {
    const requested = ++generation
    lastLane = enqueue(async () => {
      const { register, unregister, isRegistered } = await import('@tauri-apps/plugin-global-shortcut')
      if (registered) { await unregister(registered); registered = '' }
      if (requested !== generation || !alive || paused) return
      const accelerator = identity()
      const update = (registrationStatus: string, registrationError?: string) => {
        if (requested !== generation) return
        trackBehavior('paste_queue.shortcut', { status: registrationStatus })
        const shortcut = useAppStore.getState().settings.pasteQueueShortcut
        useAppStore.getState().updateSetting('pasteQueueShortcut', { ...shortcut, registrationStatus, registrationError })
      }
      if (!owner || !accelerator) { update('Disabled'); return }
      try {
        if (await isRegistered(accelerator)) throw new Error('occupied')
        if (requested !== generation) return
        await register(accelerator, (event) => {
          if (!alive || paused || requested !== generation || !owner || event.state !== 'Released') return
          trackBehavior('paste_queue.shortcut', { status: 'pressed', phase: queue.getSnapshot().remaining ? 'ready' : 'empty' })
          if (!queue.getSnapshot().remaining) {
            showToast(translate(useAppStore.getState().locale, 'hud', 'queue.empty'), 'info', {
              durationMs: 1800,
              notify: { slot: 'flash' },
            })
            return
          }
          void queue.next()
        })
        registered = accelerator
        if (requested !== generation) { await unregister(accelerator); registered = ''; return }
        update('Registered')
      } catch {
        update('Registration failed', translate(useAppStore.getState().locale, 'hud', 'queue.shortcutFailed'))
      }
    })
    void lastLane.catch(() => { /* Keep ownership if unregister failed; a later sync can retry. */ })
  }
  syncShortcut = sync
  const stopStore = useAppStore.subscribe((state, previous) => {
    if (shortcutIdentity(state.settings.pasteQueueShortcut) !== shortcutIdentity(previous.settings.pasteQueueShortcut)) { sync(); publish() }
  })
  let stopReload = () => {}
  const resume = () => {
    paused = false
    sync()
    stopReload = registerHotkeyReloadParticipant('paste-queue', {
      stop: () => { paused = true; sync(); return lastLane }, resume,
    })
  }
  resume()
  return () => { alive = false; stopReload(); stopStore(); sync(); syncShortcut = () => {} }
}
