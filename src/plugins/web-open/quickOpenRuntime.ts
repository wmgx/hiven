import type { LauncherExecutionContext, LauncherOutput, LauncherSuggestContext } from '@hiven/plugin'
import {
  buildWebQuickOpenUrl,
  DEFAULT_MAX_QUERY_HISTORY,
  DEFAULT_WEB_QUICK_OPEN_SETTINGS,
  type WebQuickOpenEntry,
  type WebQuickOpenSettings,
} from './settings/model'
import { extractDomain, getFaviconIconSync, registerKnownFaviconDomains, warmFaviconDomains, FALLBACK_ICON } from './faviconCache'
import { testMatchPattern } from './matchPatternCache'
import { clampMaxQueryHistory, filterQueryHistory, loadQueryHistory, recordQueryHistory, removeQueryHistoryEntry } from './queryHistory'

function resolveEntryHistoryLimit(entry: WebQuickOpenEntry): number {
  return clampMaxQueryHistory(entry.maxQueryHistory ?? DEFAULT_MAX_QUERY_HISTORY)
}

function shouldRecordHistory(entry: WebQuickOpenEntry): boolean {
  return entry.recordQueryHistory === true
}

export function configuredEntries(settings: WebQuickOpenSettings | undefined): WebQuickOpenEntry[] {
  // An explicit empty list means the user removed every rule.
  return settings?.entries ?? DEFAULT_WEB_QUICK_OPEN_SETTINGS.entries
}

export type RuleContext = Pick<LauncherExecutionContext<WebQuickOpenSettings>, 'settings' | 't'>

function currentRule(ctx: RuleContext, selected: WebQuickOpenEntry): WebQuickOpenEntry | null {
  if (ctx.settings?.enabled === false) return null
  const current = configuredEntries(ctx.settings).find((entry) => entry.id === selected.id)
  // A retained button must never silently switch targets after a settings edit.
  return current && current.urlTemplate === selected.urlTemplate && current.encodeQuery === selected.encodeQuery
    ? current
    : null
}

export function unavailableRule(ctx: RuleContext) {
  return {
    ok: false as const,
    message: ctx.t(ctx.settings?.enabled === false ? 'disabledMessage' : 'ruleChangedMessage'),
  }
}

export async function openAndMaybeRecord(
  ctx: Pick<LauncherExecutionContext<WebQuickOpenSettings>, 'api' | 'storage' | 'settings' | 't'>,
  selected: WebQuickOpenEntry,
  query: string,
  requirePattern = false,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const entry = currentRule(ctx, selected)
  if (!entry) return unavailableRule(ctx)
  if (requirePattern && (!entry.matchPattern || !testMatchPattern(entry.matchPattern, query))) {
    return { ok: false, message: ctx.t('ruleChangedMessage') }
  }
  if (entry.emptyQueryBehavior === 'block' && !query.trim()) {
    return { ok: false, message: ctx.t('emptyInputMessage') }
  }
  const url = buildWebQuickOpenUrl(entry.urlTemplate, query, entry.encodeQuery)
  try {
    await ctx.api.openUrl(url)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  if (shouldRecordHistory(entry)) {
    void recordQueryHistory(ctx.storage, entry.id, query, resolveEntryHistoryLimit(entry))
  }
  return { ok: true }
}

function buildHistoryOutput(
  entry: WebQuickOpenEntry,
  items: Awaited<ReturnType<typeof loadQueryHistory>>,
  ctx: Pick<LauncherSuggestContext<WebQuickOpenSettings>, 'api' | 'storage' | 'settings' | 't'>,
): LauncherOutput {
  const icon = entrySiteIcon(entry)
  return {
    choices: items.map((item) => {
      const url = buildWebQuickOpenUrl(entry.urlTemplate, item.text, entry.encodeQuery)
      return {
        id: `history:${entry.id}:${encodeURIComponent(item.text)}`,
        title: item.text,
        subtitle: url,
        icon,
        primaryAction: () => openAndMaybeRecord(ctx, entry, item.text),
        secondaryActions: [
          {
            id: 'delete',
            title: ctx.t('queryHistory.delete'),
            run: async () => {
              await removeQueryHistoryEntry(ctx.storage, entry.id, item.text)
              return { ok: true as const, keepOpen: true as const }
            },
          },
        ],
      }
    }),
  }
}

export async function suggestHistoryForEntry(
  ctx: LauncherSuggestContext<WebQuickOpenSettings>,
  entry: WebQuickOpenEntry,
): Promise<LauncherOutput | null> {
  const runtimeEntry = currentRule(ctx, entry)
  if (!runtimeEntry || !shouldRecordHistory(runtimeEntry)) return null
  const all = await loadQueryHistory(ctx.storage, runtimeEntry.id)
  const filtered = filterQueryHistory(all, ctx.inputText)
  const current = currentRule(ctx, entry)
  if (!current || !shouldRecordHistory(current) || filtered.length === 0) return null
  return buildHistoryOutput({ ...current }, filtered, ctx)
}

/**
 * Prefer in-memory plugin-blob after warm (settings save / startup).
 * Otherwise Globe until cache is ready.
 */
export function entrySiteIcon(entry: WebQuickOpenEntry): string {
  const domain = extractDomain(entry.urlTemplate)
  if (!domain) return FALLBACK_ICON
  const cached = getFaviconIconSync(domain)
  return cached !== FALLBACK_ICON ? cached : FALLBACK_ICON
}

function domainsFromSettings(settings: WebQuickOpenSettings): string[] {
  const domains: string[] = []
  for (const entry of settings.entries ?? []) {
    const domain = extractDomain(entry.urlTemplate)
    if (domain) domains.push(domain)
  }
  registerKnownFaviconDomains(domains)
  return domains
}

/** Debounce: object-list fields fire onChange per keystroke while editing URL. */
let faviconWarmTimer: ReturnType<typeof setTimeout> | undefined

export function clearFaviconWarmTimer(): void {
  if (typeof faviconWarmTimer !== 'undefined') {
    clearTimeout(faviconWarmTimer)
    faviconWarmTimer = undefined
  }
}

export function scheduleWarmFavicons(
  settings: WebQuickOpenSettings,
  storage: Parameters<typeof warmFaviconDomains>[1],
  source: string,
  pluginId: string,
  network: Parameters<typeof warmFaviconDomains>[4],
): void {
  clearFaviconWarmTimer()
  faviconWarmTimer = setTimeout(() => {
    faviconWarmTimer = undefined
    warmFaviconDomains(domainsFromSettings(settings), storage, source, pluginId, network)
  }, 350)
}

export function defaultEntryTextKey(entry: WebQuickOpenEntry, field: 'title' | 'placeholder'): string | undefined {
  const defaults = DEFAULT_WEB_QUICK_OPEN_SETTINGS.entries.find((candidate) => candidate.id === entry.id)
  return defaults && entry[field] === defaults[field] ? `default.${entry.id}.${field}` : undefined
}
