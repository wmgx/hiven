import type { ClipboardHistoryItem } from '../storage/clipboardHistoryTypes'
import { formatBytes, formatDateTime, formatItemTime } from './clipboardHistoryGrouping'

export type MetaRow = { label: string; value: string }

export function getItemTitle(item: ClipboardHistoryItem, t: (key: string) => string) {
  if (item.isFavorite && item.favoriteTitle?.trim()) return item.favoriteTitle.trim()
  if (item.kind === 'text') return item.preview || item.text
  if (item.kind === 'image') {
    const dimensions = item.width && item.height ? ` (${item.width}×${item.height})` : ''
    return `${t('filter.image')}${dimensions}`
  }
  return item.fileNames.join(', ')
}

export function getItemSubtitle(item: ClipboardHistoryItem, locale: string, t: (key: string) => string) {
  if (item.isFavorite && item.favoriteFields?.length) return item.favoriteFields.slice(0, 2).map(({ value }) => value).join(' · ')
  const base = `${getContentTypeLabel(item, t)} · ${formatBytes(item.byteSize)} · ${formatItemTime(item.lastCopiedAt, locale)}`
  if (item.isFavorite && item.favoriteTitle?.trim() && item.kind === 'text' && item.preview) {
    return `${item.preview} · ${base}`
  }
  return base
}

export function getMetaRows(item: ClipboardHistoryItem, locale: string, t: (key: string) => string): MetaRow[] {
  const rows: MetaRow[] = [
    { label: t('meta.contentType'), value: getContentTypeLabel(item, t) },
    { label: t('meta.byteSize'), value: formatBytes(item.byteSize) },
    { label: t('meta.firstCopied'), value: formatDateTime(item.firstCopiedAt, locale) },
    { label: t('meta.lastCopied'), value: formatDateTime(item.lastCopiedAt, locale) },
  ]
  if ((item.pasteCount ?? 0) > 0) {
    rows.push({ label: t('meta.timesPasted'), value: String(item.pasteCount) })
  }


  if (item.kind === 'text' && item.text) {
    rows.splice(1, 0, { label: t('meta.characters'), value: String(item.text.length) })
    rows.splice(2, 0, { label: t('meta.words'), value: String(countWords(item.text)) })
  }
  if (item.kind === 'image' && item.width && item.height) {
    rows.splice(1, 0, { label: t('meta.dimensions'), value: `${item.width}×${item.height}` })
  }
  if (item.kind === 'files') {
    rows.splice(1, 0, { label: t('meta.files'), value: String(item.paths.length) })
  }
  if (item.sourceApp) {
    rows.splice(rows.length - 2, 0, { label: t('meta.sourceApp'), value: item.sourceApp })
  }

  return rows
}

export function getContentTypeLabel(item: ClipboardHistoryItem, t: (key: string) => string) {
  if (item.kind === 'text') return t('filter.text')
  if (item.kind === 'image') return item.contentType
  return t('filter.files')
}

function countWords(text: string) {
  return text.trim().split(/\s+/).filter(Boolean).length
}
