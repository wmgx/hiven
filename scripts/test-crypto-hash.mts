#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { md5Hex, md5Text } from '../src/kits/hash.ts'

const encoder = new TextEncoder()
for (const text of ['', 'abc', 'hello 世界', 'a'.repeat(1000)]) {
  const expected = createHash('md5').update(text).digest('hex')
  assert.equal(md5Hex(encoder.encode(text)), expected, `md5Hex ${text.slice(0, 8)}`)
  assert.equal(md5Text(text), expected, `md5Text ${text.slice(0, 8)}`)
}
console.log('crypto md5 test passed')
