import assert from 'node:assert/strict'
import { encodeDecodeCore } from './helpers/text-transform-cores.mjs'

const {
  base64Encode,
  base64Decode,
  urlEncode,
  urlDecode,
  htmlEncode,
  htmlDecode,
  escapeSlashes,
  unescapeSlashes,
} = encodeDecodeCore

// Literal escapes and real newlines must survive a workbench round trip.
const input = 'C:\\notes\\temp\n"你好" & <world>'
for (const [encode, decode] of [
  [base64Encode, base64Decode],
  [urlEncode, urlDecode],
  [htmlEncode, htmlDecode],
  [escapeSlashes, unescapeSlashes],
]) {
  assert.equal(decode(encode(input)), input)
}
assert.throws(() => base64Decode('%%%'))

// URL-safe and unpadded base64 decode cleanly; invalid words reject.
assert.equal(base64Decode('SGVsbG8gV29ybGQ'), 'Hello World')
assert.equal(base64Decode('Pz8-'), '??>')
assert.equal(base64Decode('Pz8+'), '??>')
assert.throws(() => base64Decode('hello'))
assert.equal(htmlDecode('&#65;&#x42;&nbsp;&apos;&amp;lt;&#0;'), 'AB\u00a0\'&lt;&#0;')
assert.equal(unescapeSlashes('\\u4f60\\u597d \\ud83d\\ude00 \\n'), '你好 😀 \n')
console.log('encode-decode core checks passed')
