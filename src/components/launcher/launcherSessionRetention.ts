/** How long a blur-dismissed launcher keeps its content before it is cleared. */
export const LAUNCHER_BLUR_RETAIN_MS = 20_000

/**
 * Keeps one dismissed launcher session alive for a short time.
 * The deadline is checked against the clock as well as the timer, because a
 * hidden WebView can throttle timers.
 */
export function createLauncherSessionRetention() {
  let until = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const release = () => {
    until = 0
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  return {
    hold(onExpire: () => void) {
      release()
      until = Date.now() + LAUNCHER_BLUR_RETAIN_MS
      timer = setTimeout(() => {
        release()
        onExpire()
      }, LAUNCHER_BLUR_RETAIN_MS)
    },
    isHeld: () => until > Date.now(),
    /** Settle on reopen. Returns true when held content must be dropped instead of shown. */
    settleOnOpen(canResume: boolean): boolean {
      if (until === 0) return false
      if (canResume && until > Date.now()) {
        // Consumers of this open still ask isHeld(); only the expiry is cancelled.
        until = Number.POSITIVE_INFINITY
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        return false
      }
      release()
      return true
    },
    release,
  }
}
