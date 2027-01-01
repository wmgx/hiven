import type { LucideIcon } from 'lucide-react'
import {
  Bomb,
  Calculator,
  Clipboard,
  Clock,
  Coins,
  Dices,
  GitCompare,
  Globe,
  Image,
  Languages,
  List,
  ListCollapse,
  Loader2,
  QrCode,
  Regex,
  StickyNote,
  Table,
} from 'lucide-react'

const ICON_TONE_COUNT = 12

const PLUGIN_ICON_MAP: Record<string, LucideIcon> = {
  translate: Languages,
  'clipboard-history': Clipboard,
  'web-open': Globe,
  'text-diff': GitCompare,
  calculator: Calculator,
  csv: Table,
  'date-time-assistant': Clock,
  'regex-tester': Regex,
  random: Dices,
  'ai-writing': ListCollapse,
  'qr-code': QrCode,
  'text-explode': Bomb,
  'text-tools': List,
  'image-tools': Image,
  memo: StickyNote,
  'currency-converter': Coins,
}

function pluginIconTone(pluginId: string) {
  return pluginId.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % ICON_TONE_COUNT
}

function pluginIconText(title: string): string {
  const firstChar = title.charAt(0)
  if (!firstChar) return '?'
  if (/[\u4e00-\u9fff]/.test(firstChar)) return firstChar
  return firstChar.toUpperCase()
}

export function PluginRowIcon({
  pluginId,
  title,
  loading,
}: {
  pluginId: string
  title: string
  loading?: boolean
}) {
  const tone = pluginIconTone(pluginId)
  const Icon = PLUGIN_ICON_MAP[pluginId]
  return (
    <div className={`plugins-row-icon plugins-row-icon--tone-${tone}`}>
      {loading
        ? <Loader2 size={17} className="animate-spin" />
        : Icon
          ? <Icon size={17} strokeWidth={2} />
          : <span className="plugins-row-icon-char">{pluginIconText(title)}</span>}
    </div>
  )
}

export function PluginsListSkeleton({ label }: { label: string }) {
  return (
    <div className="plugins-list-skeleton" role="status" aria-label={label} aria-busy="true">
      {Array.from({ length: 6 }, (_, index) => (
        <div className="plugins-list-skeleton-row" key={index} aria-hidden="true">
          <span className="plugins-list-skeleton-icon" />
          <span className="plugins-list-skeleton-copy">
            <span className="plugins-list-skeleton-name" />
            <span className="plugins-list-skeleton-desc" />
          </span>
        </div>
      ))}
    </div>
  )
}
