import assert from 'node:assert/strict'
import { DEFAULT_CLIPBOARD_HISTORY_SETTINGS, resolveClipboardHistoryRetentionMonths } from '../src/plugins/clipboard-history/settings/model.ts'

assert.equal(DEFAULT_CLIPBOARD_HISTORY_SETTINGS.retentionMonths, 3)
assert.equal('maxItems' in DEFAULT_CLIPBOARD_HISTORY_SETTINGS, false)
assert.equal('retentionDays' in DEFAULT_CLIPBOARD_HISTORY_SETTINGS, false)
assert.equal('maxTotalCacheBytes' in DEFAULT_CLIPBOARD_HISTORY_SETTINGS, false)
for (const value of [1, 3, 12]) assert.equal(resolveClipboardHistoryRetentionMonths(value), value)
for (const value of [0, 13, -1, 1.5, NaN, Infinity, null, undefined, '12']) assert.equal(resolveClipboardHistoryRetentionMonths(value), 3)
console.log('clipboard month settings passed')
