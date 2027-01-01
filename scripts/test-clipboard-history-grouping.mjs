import assert from 'node:assert/strict'
import { formatBytes, groupItemsByDay } from '../src/plugins/clipboard-history/surfaces/clipboardHistoryGrouping.ts'

const OriginalDateTimeFormat = Intl.DateTimeFormat
let formatters = 0
Intl.DateTimeFormat = function (...args) {
  formatters++
  return new OriginalDateTimeFormat(...args)
}

try {
  const timestamp = new Date(2020, 0, 15, 12).getTime()
  const items = Array.from({ length: 500 }, (_, id) => ({ id, lastCopiedAt: timestamp }))
  const started = performance.now()
  const groups = groupItemsByDay(items, 'zh', (key) => key)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].label, new OriginalDateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(timestamp))
  assert.deepEqual([...groups[0].items], items)
  assert.equal(formatters, 1, 'grouping must reuse its date formatter across history entries')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2 KB')
  assert.equal(formatBytes(1024 * 1024 * 1.5), '1.5 MB')
  console.log(`clipboard grouping passed: 500 items in ${(performance.now() - started).toFixed(1)}ms`)
} finally {
  Intl.DateTimeFormat = OriginalDateTimeFormat
}
