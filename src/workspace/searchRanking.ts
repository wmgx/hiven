import { customPinyin, pinyin } from 'pinyin-pro'
import type { Locale } from '../i18n'

// Registered lazily on first pinyin call so searchRanking.ts has zero module-level
// side effects and tree-shakes out of bundles (e.g. pluginSurface) that don't use it.
let customPinyinInitialized = false
function ensureCustomPinyin(): void {
  if (customPinyinInitialized) return
  customPinyinInitialized = true
  // pinyin-pro reads 重 as zhòng here; this common word is always chóng.
  customPinyin({ 去重: 'qù chóng' })
}

export type SearchableFields = {
  id: string
  title: string
  titleI18n?: Partial<Record<Locale, string>>
  description?: string
  descriptionI18n?: Partial<Record<Locale, string>>
  aliases?: string[]
  usageKey?: string
}

/**
 * Short queries only match token prefixes / acronyms / pinyin initials,
 * except words of at least two Han characters (Chinese titles have no spaces).
 * Arbitrary mid-token substring (`base`/`session`/`clause` containing `se`) is disabled.
 */
const SUBSTRING_MIN_QUERY_LENGTH = 3

function localizedText(text: string, i18nMap: Partial<Record<Locale, string>> | undefined, locale: Locale): string {
  return i18nMap?.[locale] ?? text
}

export function getAcronym(name: string): string {
  return name.split(/[-_\s.]+/).filter(Boolean).map((word) => word[0]).join('')
}

function tokenizeSearchText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter(Boolean)
}

function allowMidTokenSubstring(query: string): boolean {
  return query.length >= SUBSTRING_MIN_QUERY_LENGTH || /^\p{Script=Han}{2,}$/u.test(query)
}

/** Token/word prefix: "se" → settings; not base64. */
export function tokenPrefixMatch(text: string, query: string): boolean {
  if (!text || !query) return false
  const q = query.toLowerCase()
  const lower = text.toLowerCase()
  if (lower.startsWith(q)) return true
  return tokenizeSearchText(lower).some((token) => token.startsWith(q))
}

const SEARCH_CACHE_MAX_ENTRIES = 2000
const pinyinCache = new Map<string, { full: string; initials: string }>()
const mixedAcronymCache = new Map<string, string>()

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.size >= SEARCH_CACHE_MAX_ENTRIES) {
    const evictCount = Math.floor(SEARCH_CACHE_MAX_ENTRIES / 2)
    let removed = 0
    for (const oldestKey of cache.keys()) {
      cache.delete(oldestKey)
      if (++removed >= evictCount) break
    }
  }
  cache.set(key, value)
}

export function pinyinMatch(text: string, query: string): boolean {
  if (!text || !query) return false
  if (!/^[a-z0-9\s]+$/.test(query) || !/[\u4e00-\u9fff]/.test(text)) return false
  query = query.replace(/\s+/g, '')
  if (!query) return false

  let cached = pinyinCache.get(text)
  if (!cached) {
    ensureCustomPinyin()
    const full = pinyin(text, { toneType: 'none', separator: '' }).toLowerCase().replace(/\s+/g, '')
    const initials = pinyin(text, { pattern: 'first', toneType: 'none', separator: '' }).toLowerCase().replace(/\s+/g, '')
    cached = { full, initials }
    setBoundedCache(pinyinCache, text, cached)
  }

  // Initials are always prefix-based (sz for 设置).
  if (cached.initials.startsWith(query)) return true

  // Full pinyin: short queries only allow prefix (avoid base64 → "se").
  if (allowMidTokenSubstring(query)) {
    return cached.full.includes(query)
  }
  return cached.full.startsWith(query)
}

export function mixedAcronymMatch(text: string, query: string): boolean {
  if (!text || !query) return false
  if (!/^[a-z]+$/.test(query)) return false

  let cached = mixedAcronymCache.get(text)
  if (!cached) {
    ensureCustomPinyin()
    const words = text.split(/[-_\s.]+/).filter(Boolean)
    cached = words.map((word) => {
      if (/[一-鿿]/.test(word[0])) {
        return pinyin(word, { pattern: 'first', toneType: 'none', separator: '' }).toLowerCase()
      }
      return word[0].toLowerCase()
    }).join('')
    setBoundedCache(mixedAcronymCache, text, cached)
  }

  return cached.startsWith(query)
}

/**
 * Locale-independent search normalization:
 * 1. Strip invisible format characters (LTR/RTL marks, zero-width spaces, soft hyphen, BOM).
 * 2. Collapse all whitespace including CJK full-width space (U+3000) to single ASCII space.
 * 3. Lowercase via ASCII/Unicode invariant `toLowerCase()` (never locale-dependent).
 */
const INVISIBLE_FORMAT_RE = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g

export function normalizeSearchText(input: string): string {
  if (!input) return ''
  return input
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
    .toLowerCase()
}

/** Match tier for one human-readable string; 0 means no match. */
function fieldTextMatchTier(text: string, query: string, prefixTier: number): number {
  if (!text) return 0

  const lower = normalizeSearchText(text)
  if (!lower) return 0
  if (lower === query) return 6
  if (lower.startsWith(query)) return prefixTier
  if (tokenPrefixMatch(lower, query)) return 3
  if (
    pinyinMatch(text, query) ||
    mixedAcronymMatch(text, query) ||
    getAcronym(lower).startsWith(query)
  ) return 2
  if (allowMidTokenSubstring(query) && lower.includes(query)) return 1
  return 0
}

/** Single match classification shared by filtering and scoring. */
function searchableFieldsMatchTier(fields: SearchableFields, query: string, locale: Locale): number {
  const whole = wholeQueryMatchTier(fields, query, locale)
  if (whole || !/\s/.test(query)) return whole
  // Several words: every word must match the title or an alias (AND). Capped below a
  // whole-query prefix so "图片 base64" ranks under a title that starts with the full text.
  let tier = 3
  for (const word of query.split(/\s+/)) {
    if (!word) continue
    tier = Math.min(tier, wholeQueryMatchTier(fields, word, locale))
    if (!tier) return 0
  }
  return tier
}

function wholeQueryMatchTier(fields: SearchableFields, query: string, locale: Locale): number {
  const title = localizedText(fields.title || '', fields.titleI18n, locale)
  let tier = fieldTextMatchTier(title, query, 4)
  if (tier === 6) return tier

  for (const alias of fields.aliases ?? []) {
    tier = Math.max(tier, fieldTextMatchTier(alias, query, 5))
    if (tier === 6) return tier
  }

  // Pinyin for Chinese catalog name when UI locale shows a different title.
  const zhTitle = fields.titleI18n?.zh ?? ''
  if (
    tier < 2 &&
    zhTitle &&
    zhTitle !== title &&
    (pinyinMatch(zhTitle, query) || mixedAcronymMatch(zhTitle, query))
  ) {
    tier = Math.max(tier, 2)
  }

  return tier
}

/**
 * Whether a launcher/plugin row matches the query.
 *
 * Intentionally does NOT match:
 * - internal `id` / systemKey (path hashes, host:view:settings substrings)
 * - description / subtitle (hidden English copy like "session", "clause")
 * - every locale's title at once (only current locale title + intentional aliases)
 */
export function searchableFieldsMatch(fields: SearchableFields, q: string, locale: Locale): boolean {
  const query = normalizeSearchText(q)
  if (!query) return true
  return searchableFieldsMatchTier(fields, query, locale) > 0
}

/**
 * Description recall, used only when nothing matched by name: every word must appear in
 * the current-locale description (prefix rules as for titles).
 */
export function searchableDescriptionMatch(fields: SearchableFields, q: string, locale: Locale): boolean {
  const description = localizedText(fields.description || '', fields.descriptionI18n, locale)
  const normalized = normalizeSearchText(q)
  const words = normalized ? normalized.split(' ') : []
  return Boolean(description) && words.length > 0 && words.every((word) => fieldTextMatchTier(description, word, 4) > 0)
}

// ─── Match Ranges (pure data for rendering) ─────────────────────────────────

export type MatchRange = { start: number; end: number }

export type MatchType = 'substring' | 'pinyin' | 'acronym' | 'none'

export type MatchResult = {
  ranges: MatchRange[]
  type: MatchType
}

/**
 * Compute match ranges for a title string against the query.
 * Returns the first matching substring range, or pinyin/acronym indicator.
 * Ranges are indices into the `title` string as displayed.
 */
export function computeTitleMatchRanges(title: string, q: string, locale: Locale): MatchResult {
  void locale
  if (!q) return { ranges: [], type: 'none' }

  const lowerTitle = title.toLowerCase()
  const lowerQ = q.trim().toLowerCase()
  if (!lowerQ) return { ranges: [], type: 'none' }

  // Use the same short-query rule as filtering (not mid-token "se" in Base64).
  if (!allowMidTokenSubstring(lowerQ)) {
    if (lowerTitle.startsWith(lowerQ)) {
      return { ranges: [{ start: 0, end: lowerQ.length }], type: 'substring' }
    }
    const tokenRe = /[a-z0-9\u4e00-\u9fff]+/gi
    let match: RegExpExecArray | null
    while ((match = tokenRe.exec(title)) !== null) {
      if (match[0].toLowerCase().startsWith(lowerQ)) {
        return {
          ranges: [{ start: match.index, end: match.index + lowerQ.length }],
          type: 'substring',
        }
      }
    }
  } else {
    const idx = lowerTitle.indexOf(lowerQ)
    if (idx !== -1) {
      return { ranges: [{ start: idx, end: idx + lowerQ.length }], type: 'substring' }
    }
  }

  // Pinyin / acronym indicators (no character ranges)
  if (/^[a-z0-9\s]+$/.test(lowerQ)) {
    if (pinyinMatch(title, lowerQ)) {
      return { ranges: [], type: 'pinyin' }
    }
    const acronym = getAcronym(lowerTitle)
    if (acronym.startsWith(lowerQ) || mixedAcronymMatch(title, lowerQ)) {
      return { ranges: [], type: acronym.startsWith(lowerQ) ? 'acronym' : 'pinyin' }
    }
  }

  return { ranges: [], type: 'none' }
}

/**
 * Pure text-match score for searchable fields.
 * Usage / recency live only in launcher ranking (`frecencyScore`); this function
 * does not take usage inputs.
 */
export function scoreSearchableFields(
  fields: SearchableFields,
  q: string,
  locale: Locale,
): number {
  const query = normalizeSearchText(q)
  if (!query) return 0
  return searchableFieldsMatchTier(fields, query, locale) * 1000
}

/**
 * Warm the pinyin / mixed-acronym caches for a batch of candidate labels during idle time,
 * avoiding a 65–120ms cold `pinyin-pro` spike on the user's first ASCII keystroke.
 */
export function prewarmPinyinCache(texts: Iterable<string>): void {
  ensureCustomPinyin()
  for (const text of texts) {
    if (!text || pinyinCache.has(text)) continue
    if (!/[\u4e00-\u9fff]/.test(text)) continue
    const full = pinyin(text, { toneType: 'none', separator: '' }).toLowerCase().replace(/\s+/g, '')
    const initials = pinyin(text, { pattern: 'first', toneType: 'none', separator: '' }).toLowerCase().replace(/\s+/g, '')
    setBoundedCache(pinyinCache, text, { full, initials })
    if (!mixedAcronymCache.has(text)) {
      const words = text.split(/[-_\s.]+/).filter(Boolean)
      const mixed = words.map((word) => {
        if (/[\u4e00-\u9fff]/.test(word[0])) {
          return pinyin(word, { pattern: 'first', toneType: 'none', separator: '' }).toLowerCase()
        }
        return word[0].toLowerCase()
      }).join('')
      setBoundedCache(mixedAcronymCache, text, mixed)
    }
  }
}
