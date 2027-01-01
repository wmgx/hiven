import type { PluginPrivateStorageApi } from '@hiven/plugin'
import { EMPTY_DB, readDb, type MemoDb } from './model'

// One in-memory copy per window. The page writes in its own window, so the launcher
// reads again whenever it comes back to the front.
const KEY = 'db'
let current: MemoDb = EMPTY_DB
let canSave = false
let loading: Promise<MemoDb> | null = null
let writing: Promise<void> = Promise.resolve()
const listeners = new Set<() => void>()
let cacheInvalidationMounted = false

/** Drop the cached load promise so the next read pulls fresh state from storage. */
export function invalidateMemoCache(): void {
  loading = null
}

function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible') invalidateMemoCache()
}

function mountCacheInvalidationListeners(): void {
  if (cacheInvalidationMounted) return
  cacheInvalidationMounted = true
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', invalidateMemoCache)
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }
}

export const memoSnapshot = () => current
export function subscribeMemo(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function loadMemo(storage: PluginPrivateStorageApi, options?: { force?: boolean }): Promise<MemoDb> {
  mountCacheInvalidationListeners()
  if (options?.force) loading = null
  if (!loading) {
    const request = writing.then(() => storage.kv.get(KEY)).then(value => {
      current = readDb(value)
      canSave = true
      listeners.forEach(listener => listener())
      return current
    }).catch(error => {
      if (loading === request) loading = null
      throw error
    })
    loading = request
  }
  // Later saves replace `current`; never hand out the snapshot from load time.
  return loading.then(() => current)
}

export function refreshMemo(storage: PluginPrivateStorageApi): Promise<MemoDb> {
  return loadMemo(storage, { force: true })
}

/** Writes are serialized; the caller only sees the new db once storage accepted it. */
export function saveMemo(storage: PluginPrivateStorageApi, next: MemoDb): Promise<void> {
  if (!canSave) {
    return Promise.reject(new Error('Memo storage has not loaded successfully'))
  }
  const write = writing.then(() => storage.kv.set(KEY, next)).then(() => {
    current = next
    listeners.forEach(listener => listener())
  })
  writing = write.catch(() => {})
  return write
}

/** What a root search result asked to open. Travels as the page's initial text. */
export type OpenTarget = { type: 'record' | 'kind'; id: string; query: string } | { type: 'search'; query: string }

export function encodeOpenTarget(memoOpen: OpenTarget): string {
  return JSON.stringify({ memoOpen })
}

/** Null for a page opened on its own, or with text that is not one of our own requests. */
export function decodeOpenTarget(initialText: string | undefined): OpenTarget | null {
  if (!initialText) return null
  try {
    const target = (JSON.parse(initialText) as { memoOpen?: Partial<{ type: string; id: string; query: string }> } | null)?.memoOpen
    if (typeof target?.query !== 'string') return null
    if (target.type === 'search') return { type: 'search', query: target.query }
    if ((target.type === 'record' || target.type === 'kind') && typeof target.id === 'string') return { type: target.type, id: target.id, query: target.query }
  } catch {
    // Ordinary text.
  }
  return null
}
