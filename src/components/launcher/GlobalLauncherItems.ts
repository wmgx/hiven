import { type Locale } from '../../i18n'
import { resolveDisplaySubtitle, resolveDisplayTitle } from '../../workspace/launcher/display'
import type { LauncherItem as DomainLauncherItem } from '../../workspace/launcher/types'
import { usePluginSurfaceShortcutStore, type PluginSurfaceShortcut } from '../../workspace/pluginSurfaceShortcuts'
import { computeTitleMatchRanges } from '../../workspace/searchRanking'
import type { LauncherMixedItem } from './LauncherMixedList'

export type GlobalLauncherItem = LauncherMixedItem

/**
 * Map already-ranked domain launcher items to the UI list model.
 * Ordering is owned by `rankLauncherItems`; this function does not re-score.
 */
export function buildGlobalLauncherItems({
  rankedLauncherItems,
  query,
  locale,
}: {
  rankedLauncherItems: DomainLauncherItem[]
  query: string
  locale: Locale
}): GlobalLauncherItem[] {
  const q = query.trim()
  const shortcuts = usePluginSurfaceShortcutStore.getState().shortcuts

  return rankedLauncherItems.map((domainItem) => {
    const title = resolveDisplayTitle(domainItem.display, locale)
    const match = q ? computeTitleMatchRanges(title, q, locale) : undefined
    const troubleSubtitle = domainItem.trouble
      ? (() => {
        const label = domainItem.trouble.labelI18n?.[locale] ?? domainItem.trouble.label
        const actionLabel = domainItem.trouble.actionLabelI18n?.[locale] ?? domainItem.trouble.actionLabel
        return actionLabel ? `${label} · ${actionLabel}` : label
      })()
      : ''
    const rawSubtitle = troubleSubtitle
      || domainItem.display.subtitlePresentation?.text
      || resolveDisplaySubtitle(domainItem.display, locale)
      || ''
    // Subtitle is now always rendered (not just on selection), so a subtitle
    // that only repeats the title case-insensitively ("Settings" / "settings")
    // is pure noise once it's permanently on screen — drop it.
    const subtitle = rawSubtitle.trim().toLowerCase() === title.trim().toLowerCase() ? '' : rawSubtitle
    return {
      kind: 'domain' as const,
      id: domainItem.systemKey,
      title,
      subtitle,
      icon: domainItem.display.icon,
      aliases: domainItem.display.aliases,
      shortcut: domainItem.display.shortcut ?? resolveItemShortcutLabel(domainItem.systemKey, shortcuts),
      disabled: Boolean(domainItem.disabledReason),
      domainItem,
      matchRanges: match?.ranges,
      matchType: match?.type,
    }
  })

}

// ─── Shortcut Resolution ────────────────────────────────────────────────────

const PLUGIN_SURFACE_PREFIX = 'plugin-surface:'

/**
 * Given a launcher item's systemKey, look up the bound shortcut and return a
 * formatted mac-symbol label (e.g. "⌘⇧V"). Returns undefined if no shortcut
 * is bound or if the shortcut is disabled.
 */
function resolveItemShortcutLabel(
  systemKey: string,
  shortcuts: Record<string, PluginSurfaceShortcut>,
): string | undefined {
  if (!systemKey.startsWith(PLUGIN_SURFACE_PREFIX)) return undefined
  // systemKey: "plugin-surface:${source}:${pluginId}:${surfaceId}"
  // shortcut store key: "${source}:${pluginId}:${surfaceId}"
  const shortcutKey = systemKey.slice(PLUGIN_SURFACE_PREFIX.length)
  const shortcut = shortcuts[shortcutKey]
  if (!shortcut || !shortcut.enabled || !shortcut.accelerator) return undefined
  return formatAcceleratorToMacSymbols(shortcut.accelerator)
}

/**
 * Convert an Electron/Tauri accelerator string (e.g. "Cmd+Shift+V") to compact
 * mac symbol notation (e.g. "⌘⇧V").
 */
function formatAcceleratorToMacSymbols(accelerator: string): string {
  return accelerator
    .replace(/\bCmdOrCtrl\b/g, '⌘')
    .replace(/\bCommandOrControl\b/g, '⌘')
    .replace(/\bCommand\b/g, '⌘')
    .replace(/\bCmd\b/g, '⌘')
    .replace(/\bCtrl\b/g, '⌃')
    .replace(/\bShift\b/g, '⇧')
    .replace(/\bAlt\b/g, '⌥')
    .replace(/\bOption\b/g, '⌥')
    .replace(/\+/g, '')
}
