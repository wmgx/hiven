import type { ClipboardHistoryItem } from '../storage/clipboardHistoryTypes'

export function groupItemsByDay<T extends Pick<ClipboardHistoryItem, 'lastCopiedAt'>>(
  items: readonly T[],
  locale: string,
  t: (key: string) => string,
): Array<{ label: string; items: T[] }> {
  const groups: Array<{ label: string; items: T[] }> = []
  const dateFormat = new Intl.DateTimeFormat(resolveIntlLocale(locale), { month: 'short', day: 'numeric' })
  for (const item of items) {
    const label = formatGroupLabel(item.lastCopiedAt, dateFormat, t)
    const group = groups.find((entry) => entry.label === label)
    if (group) {
      group.items.push(item)
    } else {
      groups.push({ label, items: [item] })
    }
  }
  return groups
}

function formatGroupLabel(timestamp: number, dateFormat: Intl.DateTimeFormat, t: (key: string) => string) {
  const date = new Date(timestamp)
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (isSameDay(date, today)) return t('group.today')
  if (isSameDay(date, yesterday)) return t('group.yesterday')
  return dateFormat.format(date)
}

function isSameDay(left: Date, right: Date) {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate()
}

export function formatDateTime(timestamp: number, locale: string) {
  return new Intl.DateTimeFormat(resolveIntlLocale(locale), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(timestamp))
}

export function formatItemTime(timestamp: number, locale: string) {
  const date = new Date(timestamp)
  if (isSameDay(date, new Date())) {
    return new Intl.DateTimeFormat(resolveIntlLocale(locale), {
      hour: '2-digit',
      minute: '2-digit',
    }).format(date)
  }
  return formatDateTime(timestamp, locale)
}

export function resolveIntlLocale(locale: string) {
  const intlLocales: Record<string, string> = {
    zh: 'zh-CN',
    en: 'en-US',
  }
  return intlLocales[locale] ?? 'en-US'
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
