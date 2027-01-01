import type { FullProcessResult } from './csvCore'

export type MainView = 'table' | 'output' | 'source'

export type CsvGridRow = {
  id: number
  [key: string]: string | number
}

export type GridColumnIdentity = { key: string; index: number; sourceIndex: number; header: string; label: string }
export type PositionSort = { columnKey: string; columnIndex: number; header: string; direction: 'ASC' | 'DESC' }

export const gridColumnKey = (index: number) => `csv-column-${index}`

export function gridColumnIdentities(headers: string[], sourceHeaders: string[] = headers): GridColumnIdentity[] {
  const counts = new Map<string, number>()
  for (const header of headers) counts.set(header, (counts.get(header) ?? 0) + 1)
  const occurrences = new Map<string, number>()
  return headers.map((header, index) => {
    const occurrence = occurrences.get(header) ?? 0
    occurrences.set(header, occurrence + 1)
    const matches = sourceHeaders.flatMap((candidate, sourceIndex) => candidate === header ? [sourceIndex] : [])
    return {
      key: gridColumnKey(index),
      index,
      sourceIndex: matches[occurrence] ?? index,
      header,
      label: (counts.get(header) ?? 0) > 1 ? `${header} (${occurrence + 1})` : header,
    }
  })
}

/** Inclusive block in display-space (row ids + column keys). */
export type CellBlock = {
  start: { rowId: number; columnKey: string }
  end: { rowId: number; columnKey: string }
}

export type FullJobState =
  | { status: 'idle' }
  | { status: 'running'; ratio: number; phase: string }
  | {
      status: 'done'
      rows: number
      cols: number
      bytes: number
      output: string
      result: FullProcessResult
      jobKey: string
      snapshot: { sourceText: string; parameters: string }
    }
  | { status: 'error'; message: string }

export function normalizeBlock(block: CellBlock, displayRows: CsvGridRow[], columns: GridColumnIdentity[]) {
  const rowOrder = displayRows.map((r) => r.id)
  const i0 = rowOrder.indexOf(block.start.rowId)
  const i1 = rowOrder.indexOf(block.end.rowId)
  const keys = columns.map((column) => column.key)
  const j0 = keys.indexOf(block.start.columnKey)
  const j1 = keys.indexOf(block.end.columnKey)
  if (i0 < 0 || i1 < 0 || j0 < 0 || j1 < 0) return null
  const rMin = Math.min(i0, i1)
  const rMax = Math.max(i0, i1)
  const cMin = Math.min(j0, j1)
  const cMax = Math.max(j0, j1)
  return {
    rowIds: rowOrder.slice(rMin, rMax + 1),
    columns: columns.slice(cMin, cMax + 1),
    rMin,
    rMax,
    cMin,
    cMax,
  }
}

export function isInBlock(
  rowId: number,
  columnKey: string,
  block: CellBlock | null,
  displayRows: CsvGridRow[],
  columns: GridColumnIdentity[],
): boolean {
  if (!block) return false
  const n = normalizeBlock(block, displayRows, columns)
  if (!n) return false
  return n.rowIds.includes(rowId) && n.columns.some((column) => column.key === columnKey)
}

export function blockToTsv(block: CellBlock, displayRows: CsvGridRow[], columns: GridColumnIdentity[]): string {
  const n = normalizeBlock(block, displayRows, columns)
  if (!n) return ''
  const lines = n.rowIds.map((id) => {
    const row = displayRows.find((r) => r.id === id)
    return n.columns.map((column) => String(row?.[column.key] ?? '')).join('\t')
  })
  return lines.join('\n')
}

export function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * initialText may already be file *contents* (host resolved a path) or plain CSV.
 * Surface never imports Tauri — path resolution happens in launcher host.
 * Empty by default — no demo sample.
 */
export function resolveInitialSource(text: string | undefined): { source: string; fileLabel?: string } {
  if (!text?.trim()) return { source: '' }
  return { source: text }
}
