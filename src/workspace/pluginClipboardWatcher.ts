import { readNativeClipboardChangeCount } from './nativeClipboard'
import { isNativeDesktopRuntime } from '../utils/runtimeEnv'

export const NATIVE_CLIPBOARD_CHANGED_EVENT = 'hiven://clipboard-changed'
const readClipboardChangeCount = readNativeClipboardChangeCount

function isNativeDesktopClipboardPushSupported(): boolean {
  return isNativeDesktopRuntime()
}

async function subscribeNativeClipboardChange(
  onChange: (changeCount: number) => void,
): Promise<(() => void) | null> {
  if (!isNativeDesktopClipboardPushSupported()) return null
  try {
    const { listen } = await import('@tauri-apps/api/event')
    const unlisten = await listen<{ changeCount?: number }>(NATIVE_CLIPBOARD_CHANGED_EVENT, (event) => {
      const count = event.payload?.changeCount
      if (typeof count === 'number') {
        onChange(count)
      }
    })
    return unlisten
  } catch {
    return null
  }
}

function setNativeClipboardWatchForeground(active: boolean): void {
  if (!isNativeDesktopClipboardPushSupported()) return
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('set_clipboard_watch_foreground', { active }))
    .catch(() => {})
}

// ─── Shared Clipboard Change Ticker (Native Push + Adaptive Polling Fallback) ─

export const CLIPBOARD_TICKER_ACTIVE_WINDOW_MS = 15_000
export const CLIPBOARD_TICKER_IDLE_TIER_1_MS = 15_000
export const CLIPBOARD_TICKER_IDLE_TIER_2_MS = 60_000
export const CLIPBOARD_TICKER_IDLE_INTERVAL_1_MS = 1_000
export const CLIPBOARD_TICKER_IDLE_INTERVAL_2_MS = 1_500

export type ClipboardChangeTick = {
  changeCount: number | null
  changed: boolean
  now: number
}

export type ClipboardTickerSubscriberOptions = {
  pollIntervalMs: number
  /** Run an initial tick immediately (0ms) instead of waiting one full interval. */
  immediate?: boolean
  onTick: (tick: ClipboardChangeTick) => void | Promise<void>
}

export type ClipboardChangeTickerDeps = {
  readChangeCount?: () => Promise<number | null>
  /**
   * Optional native push subscription (macOS Rust clipboard watcher).
   * Once attached and a numeric `changeCount` is observed, periodic JS polling
   * stops completely and updates are dispatched only when native emits a change.
   */
  subscribeNativeChange?: (onChange: (changeCount: number) => void) => Promise<(() => void) | null>
  setNativeForeground?: (active: boolean) => void
  now?: () => number
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
  setIntervalFn?: typeof setInterval
  clearIntervalFn?: typeof clearInterval
}

export function computeClipboardPollIntervalMs(options: {
  baseIntervalMs: number
  idleMs: number
  foreground: boolean
}): number {
  const base = Math.max(0, Number.isFinite(options.baseIntervalMs) ? options.baseIntervalMs : 1000)
  if (options.foreground) return base
  const idleMs = Math.max(0, options.idleMs)
  if (idleMs >= CLIPBOARD_TICKER_IDLE_TIER_2_MS) {
    return Math.max(base, CLIPBOARD_TICKER_IDLE_INTERVAL_2_MS)
  }
  if (idleMs >= CLIPBOARD_TICKER_IDLE_TIER_1_MS) {
    return Math.max(base, CLIPBOARD_TICKER_IDLE_INTERVAL_1_MS)
  }
  return base
}

export function createClipboardChangeTicker(deps: ClipboardChangeTickerDeps = {}) {
  const readChangeCount = deps.readChangeCount ?? readClipboardChangeCount
  const subscribeNativeChange = deps.subscribeNativeChange
  const setNativeForeground = deps.setNativeForeground
  const now = deps.now ?? (() => Date.now())
  const subscribers = new Set<ClipboardTickerSubscriberOptions>()
  let foreground = false
  let lastActivityAt = 0
  let lastChangeCount: number | null | undefined = undefined
  let ticking = false
  let pendingImmediateTick = false
  let pendingNativeCount: number | null = null
  let nativePushReady = false
  let unlistenNative: (() => void) | null = null
  let timerId: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null = null
  let timerMode: 'timeout' | 'interval' | null = null
  let scheduledAt: number | null = null
  let generation = 0

  const isNativePushActive = () => nativePushReady && typeof lastChangeCount === 'number'

  const hasTimeoutScheduler = () => Boolean(deps.setTimeoutFn) || typeof setTimeout === 'function'
  const hasIntervalScheduler = () => Boolean(deps.setIntervalFn) || typeof setInterval === 'function'

  const getBaseIntervalMs = () => {
    let min = Infinity
    for (const sub of subscribers) {
      if (Number.isFinite(sub.pollIntervalMs) && sub.pollIntervalMs < min) {
        min = sub.pollIntervalMs
      }
    }
    return Number.isFinite(min) ? Math.max(0, min) : CLIPBOARD_TICKER_IDLE_INTERVAL_1_MS
  }

  const currentPollDelayMs = () =>
    computeClipboardPollIntervalMs({
      baseIntervalMs: getBaseIntervalMs(),
      idleMs: now() - lastActivityAt,
      foreground,
    })

  const clearTimer = () => {
    if (timerId === null) return
    if (timerMode === 'timeout') {
      const clear = deps.clearTimeoutFn ?? (typeof clearTimeout === 'function' ? clearTimeout : undefined)
      clear?.(timerId as ReturnType<typeof setTimeout>)
    } else if (timerMode === 'interval') {
      const clear = deps.clearIntervalFn ?? (typeof clearInterval === 'function' ? clearInterval : undefined)
      clear?.(timerId as ReturnType<typeof setInterval>)
    }
    timerId = null
    timerMode = null
    scheduledAt = null
  }

  const scheduleTimeout = (delayMs: number) => {
    clearTimer()
    const schedule = deps.setTimeoutFn ?? (typeof setTimeout === 'function' ? setTimeout : undefined)
    if (!schedule) return
    const clampedDelay = Math.max(0, delayMs)
    timerMode = 'timeout'
    scheduledAt = now() + clampedDelay
    timerId = schedule(() => {
      timerId = null
      timerMode = null
      scheduledAt = null
      void runTick()
    }, clampedDelay)
  }

  const startScheduling = (immediate: boolean) => {
    if (isNativePushActive() && !immediate) {
      clearTimer()
      return
    }
    if (hasTimeoutScheduler()) {
      scheduleTimeout(immediate ? 0 : currentPollDelayMs())
    } else if (hasIntervalScheduler()) {
      const schedule = deps.setIntervalFn ?? setInterval
      timerMode = 'interval'
      timerId = schedule(() => runTick(), currentPollDelayMs())
    }
  }

  const dispatchCount = (count: number | null, tickGeneration: number): Promise<unknown> => {
    if (tickGeneration !== generation || subscribers.size === 0) return Promise.resolve()
    const currentNow = now()
    let changed = false
    if (count !== null) {
      if (lastChangeCount !== undefined && lastChangeCount !== null && count !== lastChangeCount) {
        changed = true
        lastActivityAt = currentNow
      }
      lastChangeCount = count
    }
    if (isNativePushActive()) {
      clearTimer()
    }
    const tick: ClipboardChangeTick = { changeCount: count, changed, now: currentNow }
    const snapshot = [...subscribers]
    return Promise.allSettled(
      snapshot.map(async (sub) => {
        if (!subscribers.has(sub)) return
        try {
          await sub.onTick(tick)
        } catch (error) {
          console.warn('[plugin-clipboard] ticker subscriber error:', error)
        }
      }),
    )
  }

  const finishTick = () => {
    if (subscribers.size === 0) return
    if (pendingNativeCount !== null) {
      const nextCount = pendingNativeCount
      pendingNativeCount = null
      void handleNativeChange(nextCount)
      return
    }
    if (isNativePushActive()) {
      if (pendingImmediateTick) {
        pendingImmediateTick = false
        if (hasTimeoutScheduler()) {
          scheduleTimeout(0)
        } else {
          void runTick()
        }
      } else {
        clearTimer()
      }
      return
    }
    if (timerMode !== 'interval' && hasTimeoutScheduler()) {
      if (timerId === null) {
        const immediate = pendingImmediateTick
        pendingImmediateTick = false
        scheduleTimeout(immediate ? 0 : currentPollDelayMs())
      } else if (pendingImmediateTick) {
        pendingImmediateTick = false
        scheduleTimeout(0)
      }
    }
  }

  const handleNativeChange = async (count: number): Promise<void> => {
    if (subscribers.size === 0) return
    if (ticking) {
      pendingNativeCount = count
      return
    }
    ticking = true
    const tickGeneration = generation
    try {
      await dispatchCount(count, tickGeneration)
    } catch (error) {
      console.warn('[plugin-clipboard] native ticker dispatch error:', error)
    } finally {
      ticking = false
      finishTick()
    }
  }

  const runTick = async (): Promise<void> => {
    if (subscribers.size === 0) return
    if (ticking) {
      pendingImmediateTick = true
      return
    }
    ticking = true
    const tickGeneration = generation
    try {
      const count = await readChangeCount()
      await dispatchCount(count, tickGeneration)
    } catch (error) {
      console.warn('[plugin-clipboard] ticker read error:', error)
    } finally {
      ticking = false
      finishTick()
    }
  }

  const attachNativeSubscription = () => {
    if (!subscribeNativeChange || unlistenNative) return
    const attachGeneration = generation
    void subscribeNativeChange((count) => {
      if (attachGeneration !== generation || subscribers.size === 0) return
      void handleNativeChange(count)
    })
      .then((unlisten) => {
        if (!unlisten) return
        if (attachGeneration !== generation || subscribers.size === 0) {
          unlisten()
          return
        }
        unlistenNative = unlisten
        nativePushReady = true
        setNativeForeground?.(foreground)
        if (isNativePushActive()) {
          clearTimer()
        }
      })
      .catch(() => {})
  }

  const detachNativeSubscription = () => {
    nativePushReady = false
    pendingNativeCount = null
    if (unlistenNative) {
      const cleanup = unlistenNative
      unlistenNative = null
      try {
        cleanup()
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
  }

  return {
    subscribe(options: ClipboardTickerSubscriberOptions): () => void {
      const wasEmpty = subscribers.size === 0
      subscribers.add(options)
      if (wasEmpty) {
        lastActivityAt = now()
        attachNativeSubscription()
        startScheduling(Boolean(options.immediate))
      } else if (isNativePushActive()) {
        if (options.immediate) {
          if (ticking) pendingImmediateTick = true
          else if (hasTimeoutScheduler()) scheduleTimeout(0)
          else void runTick()
        }
      } else if (timerMode !== 'interval' && hasTimeoutScheduler()) {
        if (options.immediate) {
          if (ticking) pendingImmediateTick = true
          else scheduleTimeout(0)
        } else if (!ticking && scheduledAt !== null) {
          const targetDelay = currentPollDelayMs()
          if (scheduledAt > now() + targetDelay) {
            scheduleTimeout(targetDelay)
          }
        }
      }

      return () => {
        if (!subscribers.delete(options)) return
        if (subscribers.size === 0) {
          generation += 1
          clearTimer()
          detachNativeSubscription()
          lastChangeCount = undefined
          pendingImmediateTick = false
        }
      }
    },

    seedChangeCount(count: number | null) {
      if (count !== null && lastChangeCount === undefined) {
        lastChangeCount = count
        if (isNativePushActive()) {
          clearTimer()
        }
      }
    },

    notifyActivity(options?: { immediate?: boolean }) {
      lastActivityAt = now()
      if (subscribers.size === 0) return
      const immediate = options?.immediate !== false
      if (isNativePushActive()) {
        if (immediate) {
          if (ticking) pendingImmediateTick = true
          else if (hasTimeoutScheduler()) scheduleTimeout(0)
          else void runTick()
        }
        return
      }
      if (timerMode === 'interval' || !hasTimeoutScheduler()) return
      if (immediate) {
        if (ticking) pendingImmediateTick = true
        else scheduleTimeout(0)
      } else if (!ticking && scheduledAt !== null) {
        const targetDelay = currentPollDelayMs()
        if (scheduledAt > now() + targetDelay) {
          scheduleTimeout(targetDelay)
        }
      }
    },

    setForeground(active: boolean, options?: { immediate?: boolean }) {
      const wasForeground = foreground
      foreground = active
      if (subscribers.size > 0) {
        setNativeForeground?.(active)
      }
      if (active && !wasForeground) {
        this.notifyActivity({ immediate: options?.immediate ?? true })
      }
    },

    getCurrentIntervalMs(): number {
      return currentPollDelayMs()
    },

    getSubscriberCount(): number {
      return subscribers.size
    },

    isNativePushActive(): boolean {
      return isNativePushActive()
    },
  }
}

export const sharedClipboardChangeTicker = createClipboardChangeTicker({
  subscribeNativeChange: subscribeNativeClipboardChange,
  setNativeForeground: setNativeClipboardWatchForeground,
})

export function subscribeClipboardChangeTicks(options: ClipboardTickerSubscriberOptions): () => void {
  return sharedClipboardChangeTicker.subscribe(options)
}

export function notifyClipboardActivity(options?: { immediate?: boolean }): void {
  sharedClipboardChangeTicker.notifyActivity(options)
}

export function setClipboardTickerForeground(active: boolean, options?: { immediate?: boolean }): void {
  sharedClipboardChangeTicker.setForeground(active, options)
}
