/**
 * Canonical cross-window Zustand persistence synchronization helper.
 *
 * All persisted stores share this listener so every window stays consistent
 * without echoing writes back to localStorage.
 */

export interface PersistRehydrateHandle {
  rehydrate: () => unknown
}

export interface CrossWindowStorageSyncOptions {
  /** Optional predicate to skip rehydration when durable state is unchanged. */
  shouldRehydrate?: () => boolean
}

export function attachCrossWindowStorageSync(
  storageKey: string,
  persistApi: PersistRehydrateHandle | undefined,
  options?: CrossWindowStorageSyncOptions,
): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key !== storageKey && event.key !== null) return
    if (event.storageArea && event.storageArea !== window.localStorage) return
    if (options?.shouldRehydrate && !options.shouldRehydrate()) return
    void persistApi?.rehydrate()
  })
}

export function readPersistedZustandState<T>(storageKey: string): Partial<T> | undefined {
  if (typeof window === 'undefined' || !window.localStorage) return undefined
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (raw === null) return undefined
    const parsed = JSON.parse(raw) as { state?: Partial<T> } | null
    return parsed && typeof parsed === 'object' && parsed.state && typeof parsed.state === 'object'
      ? parsed.state
      : undefined
  } catch {
    return undefined
  }
}
