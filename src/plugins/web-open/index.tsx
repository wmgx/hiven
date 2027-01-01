/**
 * Browser Plugin (quick-open rules + live browser bridge)
 * Allows users to configure URL templates and quickly open web pages
 * via the launcher collect-input flow.
 */

import {
  definePlugin,
  getPluginHostSdk,
  type LauncherDynamicContext,
  type LauncherExecutionContext,
  type LauncherItemContribution,
} from '@hiven/plugin'
import {
  buildWebQuickOpenUrl,
  DEFAULT_WEB_QUICK_OPEN_SETTINGS,
  type WebQuickOpenSettings,
} from './settings/model'
import { webOpenSettingsPresentation } from './settings/schema'
import {
  extractDomain,
  registerKnownFaviconDomains,
  resolveFaviconIconForLauncher,
  FALLBACK_ICON,
} from './faviconCache'
import { replaceMatchPatternCache, testMatchPattern } from './matchPatternCache'
import { createWebOpenBackground } from './backgroundRefresh'
import {
  clearFaviconWarmTimer,
  configuredEntries,
  defaultEntryTextKey,
  entrySiteIcon,
  openAndMaybeRecord,
  scheduleWarmFavicons,
  suggestHistoryForEntry,
  unavailableRule,
} from './quickOpenRuntime'

function buildEntryLauncherItem(
  entry: WebQuickOpenSettings['entries'][number],
): LauncherItemContribution<WebQuickOpenSettings> {
  // Capture the selected target even if a caller mutates its settings object.
  entry = { ...entry }
  const aliases = Array.isArray(entry.aliases) ? entry.aliases : []
  const titleKey = defaultEntryTextKey(entry, 'title')
  const placeholderKey = defaultEntryTextKey(entry, 'placeholder')
  const title = entry.title || entry.urlTemplate
  return {
    id: entry.id,
    surfaces: ['global-launcher'],
    // Stable site/action id for favorites and existing references.
    recordUsage: true,
    display: {
      title: titleKey ?? title,
      // User text can equal a locale key. Explicit values keep it literal.
      titleI18n: titleKey ? undefined : { en: title, zh: title },
      icon: entrySiteIcon(entry),
      aliases: [
        ...aliases,
        entry.placeholder,
        entry.urlTemplate,
      ].filter(Boolean),
    },
    behavior: {
      type: 'collect-input' as const,
      input: {
        placeholder: placeholderKey ?? entry.placeholder,
        placeholderI18n: placeholderKey ? undefined : { en: entry.placeholder, zh: entry.placeholder },
        allowEmptyInput: entry.emptyQueryBehavior !== 'block',
        emptyInputMessage: entry.emptyQueryBehavior === 'block' ? 'emptyInputMessage' : undefined,
      },
    },
    suggest: (ctx) => suggestHistoryForEntry(ctx, entry),
    execute: (ctx) => openAndMaybeRecord(ctx, entry, ctx.input?.text ?? ''),
  }
}

/** Rebuilt from current settings so browsing, favorites and search share one identity. */
function buildLauncherItems(settings: WebQuickOpenSettings): LauncherItemContribution<WebQuickOpenSettings>[] {
  if (settings?.enabled === false) return []
  return configuredEntries(settings)
    .map((entry) => buildEntryLauncherItem(entry))
}

const BARE_DOMAIN_RE = /^(?:localhost(?::\d{1,5})?|127\.0\.0\.1(?::\d{1,5})?|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?)(?:\/[^\s]*)?$/i

function resolveDirectUrl(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (BARE_DOMAIN_RE.test(trimmed)) {
    const scheme = /^(?:localhost|127\.0\.0\.1)\b/i.test(trimmed) ? 'http://' : 'https://'
    return `${scheme}${trimmed}`
  }
  return null
}

let lastMatchPatternsSignature = ''

function syncMatchPatternCacheIfChanged(patterns: string[]): void {
  const signature = patterns.join('\u0000')
  if (signature === lastMatchPatternsSignature) return
  lastMatchPatternsSignature = signature
  replaceMatchPatternCache(patterns)
}

function resolveLauncherIcon(
  url: string,
  ctx: LauncherDynamicContext,
): string {
  const domain = extractDomain(url)
  if (!domain) return FALLBACK_ICON
  return resolveFaviconIconForLauncher(domain, ctx.storage, ctx.source, ctx.pluginId, ctx.network)
}

async function buildDynamicLauncherItems(ctx: LauncherDynamicContext): Promise<LauncherItemContribution[]> {
  const settings = ctx.settings as WebQuickOpenSettings | undefined
  if (settings?.enabled === false) return []
  const entries = configuredEntries(settings)
  const query = ctx.query.trim()
  if (!query) return []
  registerKnownFaviconDomains(entries.map((entry) => extractDomain(entry.urlTemplate)))

  // Only rebuild compiled matchPattern cache when configured patterns actually changed.
  syncMatchPatternCacheIfChanged(
    entries
      .map((entry) => entry.matchPattern)
      .filter((pattern): pattern is string => typeof pattern === 'string' && pattern.trim().length > 0),
  )

  const results: LauncherItemContribution[] = []

  // A. Pattern-matched entries → perform (one-step open)
  // Favicon uses plugin-internal memory/kv cache; network warm is non-blocking.
  for (const configuredEntry of entries) {
    const entry = { ...configuredEntry }
    if (!entry.matchPattern) continue
    if (!testMatchPattern(entry.matchPattern, query)) continue

    const url = buildWebQuickOpenUrl(entry.urlTemplate, query, entry.encodeQuery)
    const icon = resolveLauncherIcon(url, ctx)
    const titleKey = defaultEntryTextKey(entry, 'title')

    results.push({
      id: entry.id + '-quick',
      surfaces: ['global-launcher'],
      // Pattern-matched site templates are stable intents (e.g. google-quick).
      recordUsage: true,
      display: {
        title: titleKey ? ctx.t(titleKey) : entry.title || entry.urlTemplate,
        subtitle: url,
        icon,
        // Keep the matched query as an alias so ranking matchScore stays high
        // even if host filters by searchable fields (title-only policy).
        aliases: [query, entry.title, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].filter(Boolean),
      },
      behavior: { type: 'perform' as const },
      async execute(execCtx) {
        return openAndMaybeRecord(execCtx as LauncherExecutionContext<WebQuickOpenSettings>, entry, query, true)
      },
    })
  }

  // B. Direct URL open (supports full http(s):// URLs and bare domains / localhost)
  const directUrl = resolveDirectUrl(query)
  if (directUrl) {
    const icon = resolveLauncherIcon(directUrl, ctx)
    const cleaned = getPluginHostSdk().kits.textTransforms.cleanTrackedUrl(directUrl)

    results.push({
      id: 'direct-url-open',
      surfaces: ['global-launcher'],
      // Single stable action for "open this as URL", not the URL itself.
      recordUsage: true,
      // Participate in content intent ranking when detections include url.
      accepts: { kinds: ['url'] },
      display: {
        title: ctx.t('directOpenTitle'),
        subtitle: directUrl,
        icon,
      },
      behavior: { type: 'perform' as const },
      async execute(execCtx) {
        const current = execCtx as LauncherExecutionContext<WebQuickOpenSettings>
        if (current.settings?.enabled === false) return unavailableRule(current)
        await execCtx.api.openUrl(directUrl)
        return { ok: true }
      },
    })

    if (cleaned.ok && cleaned.changed) {
      results.push({
        id: 'direct-url-clean-open',
        surfaces: ['global-launcher'],
        recordUsage: true,
        accepts: { kinds: ['url'] },
        display: {
          title: ctx.t('cleanAndOpenTitle'),
          subtitle: cleaned.url,
          icon,
          aliases: [query, 'clean url', 'utm', '清理并打开'],
        },
        behavior: { type: 'perform' as const },
        async execute(execCtx) {
          const current = execCtx as LauncherExecutionContext<WebQuickOpenSettings>
          if (current.settings?.enabled === false) return unavailableRule(current)
          await execCtx.api.openUrl(cleaned.url)
          return { ok: true }
        },
      })
    }
  }

  return results
}

export default definePlugin<WebQuickOpenSettings>({
  background: createWebOpenBackground(clearFaviconWarmTimer),
  hooks: {
    // App start: warm favicons for current rules so launcher shows site icons after first session.
    startup(ctx) {
      const settings = (ctx.settings as WebQuickOpenSettings | undefined) ?? DEFAULT_WEB_QUICK_OPEN_SETTINGS
      scheduleWarmFavicons(settings, ctx.storage, ctx.source, ctx.pluginId, ctx.network)
    },
  },

  settings: {
    // Matches the plugin's displayName (manifest.json) — one identity, one name.
    title: 'Browser',
    titleI18n: { zh: '浏览器' },
    version: 10,
    defaultValue: DEFAULT_WEB_QUICK_OPEN_SETTINGS,
    // Settings write-through: re-warm domains when rules / URL templates change.
    onChange(ctx) {
      const settings = ctx.value ?? DEFAULT_WEB_QUICK_OPEN_SETTINGS
      scheduleWarmFavicons(settings, ctx.storage, ctx.source, ctx.pluginId, ctx.network)
    },
    ...webOpenSettingsPresentation,
  },

  launcher: {
    itemsFor: buildLauncherItems,
    dynamicItems: buildDynamicLauncherItems,
  },
})
