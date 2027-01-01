/**
 * Clipboard History Plugin — Settings Model
 */

export type ClipboardHistorySettings = {
  enabled: boolean
  automaticQueue: boolean
  recordText: boolean
  recordImages: boolean
  recordFiles: boolean
  retentionMonths: number
  maxTextBytes: number
  maxImageBytes: number
  /** Min successful pastes before an item appears in the Frequent tab. */
  frequentPasteThreshold: number
}

export const DEFAULT_CLIPBOARD_HISTORY_SETTINGS: ClipboardHistorySettings = {
  enabled: false,
  automaticQueue: true,
  recordText: true,
  recordImages: true,
  recordFiles: true,
  retentionMonths: 3,
  maxTextBytes: 256 * 1024,
  maxImageBytes: 10 * 1024 * 1024,
  frequentPasteThreshold: 3,
}

export function resolveClipboardHistoryRetentionMonths(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 12 ? value : 3
}
