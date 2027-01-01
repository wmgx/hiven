import assert from 'node:assert/strict'
import {
  loadQueryHabits,
  queryHabitBoostFromState,
  queryHabitDigest,
  recordQueryHabitInState,
} from '../src/workspace/launcher/queryHabits.ts'
import { isLauncherItemPinnable } from '../src/workspace/launcher/favorites.ts'

// 1. Query habit digest normalizes invisible format chars / full-width spaces and never embeds raw text
const digest = queryHabitDigest('  JSON\u00AD\u3000格式化\u200B ')
assert.equal(digest, queryHabitDigest('json 格式化'))
assert.match(digest, /^[0-9a-f]{16}$/)
assert.ok(!digest.includes('json'))

// 2. Habit boost increases with selection count and caps cleanly below match tier (1000)
let state = { version: 1 as const, buckets: {} }
state = recordQueryHabitInState(state, 'jf', 'plugin:text-tools:json.prettify', 1000)
const b1 = queryHabitBoostFromState(state, 'jf', 'plugin:text-tools:json.prettify')
assert.ok(b1 > 0 && b1 < 500)
for (let i = 0; i < 40; i += 1) {
  state = recordQueryHabitInState(state, 'jf', 'plugin:text-tools:json.prettify', 1000 + i)
}
const bMax = queryHabitBoostFromState(state, 'jf', 'plugin:text-tools:json.prettify')
assert.equal(bMax, 480)

// 3. Read failure never authorizes overwrite
const corruptStorage = {
  getItem: () => '{corrupt-json',
}
const failed = loadQueryHabits(corruptStorage)
assert.equal(failed.ok, false)

// 4. Pin eligibility rejects transient menu / dynamic / instant rows
assert.equal(isLauncherItemPinnable('host:app-launcher:app:safari'), true)
assert.equal(isLauncherItemPinnable('host:foreground-menu:123:save'), false)
assert.equal(isLauncherItemPinnable('plugin:text-tools:url.clean-tracking.instant'), false)

console.log('query habits & normalization checks passed')
