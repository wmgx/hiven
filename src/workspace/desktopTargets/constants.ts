/** Cap for provider.priority → ranking boost (design §4.2). */
export const PROVIDER_PRIORITY_CAP = 50

/** Soft timeout per provider list() call. */
export const DESKTOP_TARGET_PROVIDER_TIMEOUT_MS = 120

export const DESKTOP_TARGET_MAX_PER_SOURCE = 40
export const DESKTOP_TARGET_MAX_GLOBAL = 80

export function clampProviderPriority(priority: number | undefined): number {
  if (priority == null || !Number.isFinite(priority)) return 0
  return Math.max(0, Math.min(PROVIDER_PRIORITY_CAP, priority))
}
