/**
 * Pure URL tracking parameter cleaner.
 *
 * Rules are curated from public tracking-parameter conventions (ClearURLs / AdGuard):
 * - Slices the original URL string around `#` and `?` instead of reconstructing via
 *   URLSearchParams so existing percent-escapes (e.g. `%2F`) in path/values stay intact.
 * - Percent-decodes each parameter name before matching (catches `%75tm_source`, bare flags).
 * - Site-scoped rules prevent false positives (`si` is tracking on YouTube/Spotify, not generic;
 *   `t` is tracking on X/Twitter, while `t=` is playback timestamp on YouTube).
 * - User overrides are delta-based (`added` / `disabled`) so built-in updates remain active.
 */

export type UrlTrackingRuleDelta = {
  /** Key `""` applies globally; host keys (e.g. `"youtube.com"`) match host and subdomains. */
  added?: Readonly<Record<string, readonly string[]>>
  disabled?: Readonly<Record<string, readonly string[]>>
}

export type CleanTrackedUrlResult = {
  ok: boolean
  url: string
  removed: string[]
  changed: boolean
}

const GLOBAL_TRACKING_PARAMS: readonly string[] = [
  'utm_*',
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'yclid',
  'twclid',
  'ttclid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'li_fat_id',
  'mkt_tok',
  '_hsenc',
  '_hsmi',
  '__twitter_impression',
  'fb_action_ids',
  'fb_action_types',
  'fb_source',
  'mibextid',
]

/** Host-specific tracking parameters (matched on exact host or subdomain). */
export const SITE_TRACKING_RULES: Readonly<Record<string, readonly string[]>> = {
  'youtube.com': ['si', 'pp', 'feature', 'kw'],
  'youtu.be': ['si', 'pp', 'feature', 'kw'],
  'music.youtube.com': ['si', 'pp', 'feature', 'kw'],
  'twitter.com': ['s', 't', 'cn', 'src', 'refsrc', 'ref_src', 'ref_url'],
  'x.com': ['s', 't', 'cn', 'src', 'refsrc', 'ref_src', 'ref_url'],
  'instagram.com': ['igsh'],
  'spotify.com': ['si'],
  'reddit.com': [
    'correlation_id',
    'ref_campaign',
    'ref_source',
    'rdt',
    'share_id',
    '_branch_match_id',
    '$deep_link',
    '$3p',
    '$original_url',
  ],
  'tiktok.com': [
    'u_code',
    'preview_pb',
    '_d',
    '_t',
    '_r',
    'timestamp',
    'user_id',
    'share_app_name',
    'share_iid',
  ],
  'bilibili.com': [
    'spm_id_from',
    'from_spmid',
    'from_source',
    'share_source',
    'share_from',
    'share_medium',
    'share_plat',
    'share_tag',
    'share_session_id',
    'msource',
    'refer_from',
    'seid',
    'unique_k',
    'vd_source',
    'plat_id',
    'buvid',
    'bbid',
    'up_id',
    'is_story_h5',
    'timestamp',
    'ts',
    'visit_id',
    'session_id',
    'broadcast_type',
    'is_room_feed',
  ],
  'b23.tv': [
    'spm_id_from',
    'from_spmid',
    'from_source',
    'share_source',
    'share_from',
    'share_medium',
    'share_plat',
    'share_tag',
    'share_session_id',
    'buvid',
    'up_id',
    'timestamp',
    'ts',
  ],
  'xiaohongshu.com': [
    'xhsshare',
    'author_share',
    'xsec_source',
    'share_from_user_hidden',
    'shareredid',
    'share_id',
    'exsource',
    'app_version',
    'app_platform',
    'apptime',
    'appuid',
  ],
  'xhslink.com': [
    'xhsshare',
    'author_share',
    'xsec_source',
    'share_from_user_hidden',
    'shareredid',
    'share_id',
    'exsource',
    'app_version',
    'app_platform',
    'apptime',
    'appuid',
  ],
}

function hostMatchesRule(host: string, ruleHost: string): boolean {
  const h = host.toLowerCase()
  const r = ruleHost.toLowerCase()
  return h === r || h.endsWith(`.${r}`)
}

function decodeParamName(rawName: string): string {
  try {
    return decodeURIComponent(rawName.replace(/\+/g, ' ')).toLowerCase()
  } catch {
    return rawName.toLowerCase()
  }
}

function matchesPattern(name: string, pattern: string): boolean {
  const lower = pattern.toLowerCase()
  if (lower.endsWith('*')) {
    return name.startsWith(lower.slice(0, -1))
  }
  return name === lower
}

function collectEffectivePatterns(host: string, delta?: UrlTrackingRuleDelta): {
  active: string[]
  disabled: string[]
} {
  const active: string[] = [...GLOBAL_TRACKING_PARAMS]
  for (const [ruleHost, params] of Object.entries(SITE_TRACKING_RULES)) {
    if (hostMatchesRule(host, ruleHost)) {
      active.push(...params)
    }
  }
  if (delta?.added) {
    for (const [ruleHost, params] of Object.entries(delta.added)) {
      if (ruleHost === '' || hostMatchesRule(host, ruleHost)) {
        active.push(...params)
      }
    }
  }
  const disabled: string[] = []
  if (delta?.disabled) {
    for (const [ruleHost, params] of Object.entries(delta.disabled)) {
      if (ruleHost === '' || hostMatchesRule(host, ruleHost)) {
        disabled.push(...params)
      }
    }
  }
  return { active, disabled }
}

/**
 * Strip tracking query parameters from an http/https URL while preserving original
 * path encoding, non-tracking parameters, and `#fragment`.
 */
export function cleanTrackedUrl(
  input: string,
  delta?: UrlTrackingRuleDelta,
): CleanTrackedUrlResult {
  const trimmed = input.trim()
  if (!trimmed || /\s/.test(trimmed)) {
    return { ok: false, url: input, removed: [], changed: false }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, url: input, removed: [], changed: false }
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return { ok: false, url: input, removed: [], changed: false }
  }

  const hashIndex = trimmed.indexOf('#')
  const beforeHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex) : ''

  const queryIndex = beforeHash.indexOf('?')
  if (queryIndex < 0) {
    return { ok: true, url: trimmed, removed: [], changed: false }
  }

  const base = beforeHash.slice(0, queryIndex)
  const rawQuery = beforeHash.slice(queryIndex + 1)
  if (!rawQuery) {
    return { ok: true, url: trimmed, removed: [], changed: false }
  }

  const { active, disabled } = collectEffectivePatterns(parsed.hostname, delta)
  const segments = rawQuery.split('&')
  const kept: string[] = []
  const removed: string[] = []

  for (const segment of segments) {
    if (!segment) continue
    const eqIndex = segment.indexOf('=')
    const rawName = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment
    const decodedName = decodeParamName(rawName)
    const isDisabled = disabled.some((pattern) => matchesPattern(decodedName, pattern))
    const isTracked = !isDisabled && active.some((pattern) => matchesPattern(decodedName, pattern))
    if (isTracked) {
      removed.push(decodedName)
    } else {
      kept.push(segment)
    }
  }

  if (removed.length === 0) {
    return { ok: true, url: trimmed, removed: [], changed: false }
  }

  const nextUrl = kept.length > 0 ? `${base}?${kept.join('&')}${fragment}` : `${base}${fragment}`
  return {
    ok: true,
    url: nextUrl,
    removed,
    changed: nextUrl !== trimmed,
  }
}
