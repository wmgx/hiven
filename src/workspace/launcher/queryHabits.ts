/**
 * Privacy-preserving query → item habit memory.
 *
 * - Stores only a keyed FNV-1a digest of the normalized query (never raw query text).
 * - Keeps at most 4 candidate items per query digest and 320 query buckets globally.
 * - Enforces the "read failure never authorizes overwrite" storage discipline via `canSave`.
 * - Boost is strictly bounded (< 500, below one match tier of 1000).
 */

const INVISIBLE_FORMAT_RE = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g

function normalizeHabitQuery(input: string): string {
  if (!input) return ''
  return input
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
    .toLowerCase()
}

const STORAGE_KEY = 'hiven-launcher-query-habits-v1'
const MAX_QUERIES = 320
const MAX_ITEMS_PER_QUERY = 4
const MAX_HABIT_BOOST = 480

type HabitBucket = {
  items: Record<string, number>
  touchedAt: number
}

export type QueryHabitState = {
  version: 1
  buckets: Record<string, HabitBucket>
}

let cachedState: QueryHabitState | null = null
let canSave = false

/** Keyed FNV-1a digest (two independent 32-bit lanes) so raw queries are never persisted. */
export function queryHabitDigest(query: string): string {
  const normalized = normalizeHabitQuery(query)
  if (!normalized) return ''
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  const salted = `hiven-qh-v1:${normalized}`
  for (let i = 0; i < salted.length; i += 1) {
    const code = salted.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (code + i) & 0xff
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function loadQueryHabits(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null,
): { ok: true; state: QueryHabitState } | { ok: false; reason: 'unreadable' } {
  if (!storage) {
    return { ok: true, state: { version: 1, buckets: {} } }
  }
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (raw == null || raw === '') {
      canSave = true
      cachedState = { version: 1, buckets: {} }
      return { ok: true, state: cachedState }
    }
    const parsed = JSON.parse(raw) as Partial<QueryHabitState>
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.buckets || typeof parsed.buckets !== 'object' || Array.isArray(parsed.buckets)) {
      canSave = false
      return { ok: false, reason: 'unreadable' }
    }
    const buckets: Record<string, HabitBucket> = {}
    for (const [digest, bucket] of Object.entries(parsed.buckets)) {
      if (!/^[0-9a-f]{16}$/.test(digest) || !bucket || typeof bucket !== 'object') continue
      const items: Record<string, number> = {}
      if (bucket.items && typeof bucket.items === 'object') {
        for (const [key, count] of Object.entries(bucket.items)) {
          if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
            items[key] = Math.min(1000, Math.floor(count))
          }
        }
      }
      if (Object.keys(items).length > 0) {
        buckets[digest] = {
          items,
          touchedAt: typeof bucket.touchedAt === 'number' && Number.isFinite(bucket.touchedAt) ? bucket.touchedAt : 0,
        }
      }
    }
    canSave = true
    cachedState = { version: 1, buckets }
    return { ok: true, state: cachedState }
  } catch {
    // Storage read/parse failed: do NOT authorize subsequent writes that could wipe data.
    canSave = false
    return { ok: false, reason: 'unreadable' }
  }
}

export function recordQueryHabitInState(
  state: QueryHabitState,
  query: string,
  itemKey: string,
  now = Date.now(),
): QueryHabitState {
  const digest = queryHabitDigest(query)
  const key = itemKey.trim()
  if (!digest || !key) return state
  const existing = state.buckets[digest]
  const nextItems: Record<string, number> = { ...(existing?.items ?? {}) }
  nextItems[key] = Math.min(1000, (nextItems[key] ?? 0) + 1)

  const trimmedEntries = Object.entries(nextItems)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_ITEMS_PER_QUERY)
  const nextBuckets: Record<string, HabitBucket> = {
    ...state.buckets,
    [digest]: {
      items: Object.fromEntries(trimmedEntries),
      touchedAt: now,
    },
  }
  const bucketKeys = Object.keys(nextBuckets)
  if (bucketKeys.length > MAX_QUERIES) {
    const keep = new Set(
      bucketKeys
        .sort((a, b) => (nextBuckets[b]?.touchedAt ?? 0) - (nextBuckets[a]?.touchedAt ?? 0))
        .slice(0, MAX_QUERIES),
    )
    for (const k of bucketKeys) {
      if (!keep.has(k)) delete nextBuckets[k]
    }
  }
  return { version: 1, buckets: nextBuckets }
}

export function queryHabitBoostFromState(
  state: QueryHabitState | null | undefined,
  query: string,
  itemKey: string,
): number {
  if (!state) return 0
  const normalized = normalizeHabitQuery(query)
  if (!normalized) return 0
  const digest = queryHabitDigest(normalized)
  const count = state.buckets[digest]?.items[itemKey] ?? 0
  if (count <= 0) return 0
  const specificity = Math.min(20, normalized.length)
  return Math.min(MAX_HABIT_BOOST, count * 20 + specificity * 6)
}

export function getQueryHabitBoost(query: string, itemKey: string): number {
  if (!cachedState && !canSave) {
    const loaded = loadQueryHabits()
    if (!loaded.ok) return 0
  }
  return queryHabitBoostFromState(cachedState, query, itemKey)
}

export function recordQueryHabit(
  query: string,
  itemKey: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null,
): void {
  if (!cachedState) {
    const loaded = loadQueryHabits(storage)
    if (!loaded.ok) return
  }
  if (!canSave || !cachedState) return
  cachedState = recordQueryHabitInState(cachedState, query, itemKey)
  if (!storage) return
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(cachedState))
  } catch {
    // Ignore quota errors on habit cache.
  }
}
