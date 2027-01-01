/**
 * hiven - JSON Object Diff
 *
 * Rules:
 * - Objects: ignore key order (compare by key set / values)
 * - Arrays: ordered by index
 */

import { getPluginHostSdk } from '@hiven/plugin'

function lossless() {
  return getPluginHostSdk().kits.textTransforms
}

// ─── Types ──────────────────────────────────────────────────────────────────

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

export type JsonDiffChange =
  | { kind: 'added'; path: string; newValue: JsonValue }
  | { kind: 'removed'; path: string; oldValue: JsonValue }
  | { kind: 'changed'; path: string; oldValue: JsonValue; newValue: JsonValue; oldType: string; newType: string }

export interface JsonParseResult {
  ok: boolean
  value?: JsonValue
  error?: string
  line?: number
  column?: number
}

// ─── Parse ──────────────────────────────────────────────────────────────────

/**
 * Tolerate common edit-time noise so JSON mode stays active while typing:
 * - BOM
 * - trailing commas before } / ]
 *
 * Display keeps the user's raw text; structure is parsed with this relaxation.
 */
export function relaxJsonText(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/,(\s*[}\]])/g, '$1')
}

export function parseJson(text: string): JsonParseResult {
  const { parseJsonLossless } = lossless()
  const jsonText = text.replace(/^\uFEFF/, '')
  try {
    return { ok: true, value: parseJsonLossless(jsonText) as JsonValue }
  } catch {
    // Fall through to relaxed parse.
  }

  const relaxed = relaxJsonText(jsonText)
  try {
    return { ok: true, value: parseJsonLossless(relaxed) as JsonValue }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : 'Invalid JSON'
    const posMatch = msg.match(/position (\d+)/)
    let line = 1
    let column = 1
    if (posMatch) {
      const pos = parseInt(posMatch[1], 10)
      const before = relaxed.slice(0, pos)
      line = (before.match(/\n/g) || []).length + 1
      const lastNewline = before.lastIndexOf('\n')
      column = pos - lastNewline
    }
    return { ok: false, error: msg, line, column }
  }
}

// ─── Format / Diff (object: by key; array: by index) ────────────────────────

function typeOf(value: JsonValue): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (lossless().isLosslessNumber(value)) return 'number'
  return typeof value
}

/**
 * Pretty-print JSON text without sorting object keys (preserves parse order).
 * Tolerates trailing commas. Returns null if the side is not valid JSON.
 */
export function formatJsonPreserveKeyOrder(text: string): string | null {
  const parsed = parseJson(text)
  if (!parsed.ok || parsed.value === undefined) return null
  return lossless().stringifyJsonLossless(parsed.value, 2)
}

export function computeJsonDiff(
  original: JsonValue,
  modified: JsonValue,
): JsonDiffChange[] {
  const { losslessScalarEquals } = lossless()
  const changes: JsonDiffChange[] = []

  function diffRecursive(orig: JsonValue, mod: JsonValue, path: string) {
    const origType = typeOf(orig)
    const modType = typeOf(mod)

    if (origType !== modType) {
      changes.push({
        kind: 'changed',
        path,
        oldValue: orig,
        newValue: mod,
        oldType: origType,
        newType: modType,
      })
      return
    }

    if (origType !== 'object' && origType !== 'array') {
      if (!losslessScalarEquals(orig, mod)) {
        changes.push({
          kind: 'changed',
          path,
          oldValue: orig,
          newValue: mod,
          oldType: origType,
          newType: modType,
        })
      }
      return
    }

    if (Array.isArray(orig) && Array.isArray(mod)) {
      const maxLen = Math.max(orig.length, mod.length)
      for (let i = 0; i < maxLen; i++) {
        const childPath = `${path}[${i}]`
        if (i >= orig.length) {
          changes.push({ kind: 'added', path: childPath, newValue: mod[i] })
        } else if (i >= mod.length) {
          changes.push({ kind: 'removed', path: childPath, oldValue: orig[i] })
        } else {
          diffRecursive(orig[i], mod[i], childPath)
        }
      }
      return
    }

    const origObj = orig as Record<string, JsonValue>
    const modObj = mod as Record<string, JsonValue>
    const allKeys = new Set([...Object.keys(origObj), ...Object.keys(modObj)])

    for (const key of [...allKeys].sort()) {
      const childPath = path ? `${path}.${key}` : `$.${key}`
      const inOrig = Object.hasOwn(origObj, key)
      const inMod = Object.hasOwn(modObj, key)

      if (inOrig && !inMod) {
        changes.push({ kind: 'removed', path: childPath, oldValue: origObj[key] })
      } else if (!inOrig && inMod) {
        changes.push({ kind: 'added', path: childPath, newValue: modObj[key] })
      } else {
        diffRecursive(origObj[key], modObj[key], childPath)
      }
    }
  }

  diffRecursive(original, modified, '$')
  return changes
}

// ─── Path → source ranges on user text (no reformat) ────────────────────────

export type JsonPathRange = {
  startOffset: number
  endOffset: number
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
}

export type JsonHighlightRange = {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

/**
 * Offsets of the first character of each 1-based line.
 * Built once so path→line/col conversion is O(log L) instead of O(text length).
 * (The previous per-call scan from index 0 made large JSON path maps O(n²) and froze the UI.)
 */
function buildLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) starts.push(i + 1)
  }
  return starts
}

function indexToLineCol(lineStarts: number[], index: number, textLength: number): { line: number; column: number } {
  const end = Math.max(0, Math.min(index, textLength))
  // Largest lineStarts[lo] <= end
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid]! <= end) lo = mid
    else hi = mid - 1
  }
  return { line: lo + 1, column: end - lineStarts[lo]! + 1 }
}

function isJsonWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t'
}

function isNumberChar(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  // 0-9 . e E + -
  return (c >= 48 && c <= 57) || c === 46 || c === 101 || c === 69 || c === 43 || c === 45
}

/**
 * Scan user JSON source and record character ranges for each structural path
 * (`$.a`, `$.a.b`, `$[0]`, …). Tolerates trailing commas and whitespace/newlines.
 */
export function buildJsonPathLineMap(text: string): Map<string, JsonPathRange> | null {
  const source = text.replace(/^\uFEFF/, '')
  const ranges = new Map<string, JsonPathRange>()
  const lineStarts = buildLineStarts(source)
  let i = 0

  const skipWs = () => {
    while (i < source.length && isJsonWs(source[i])) i++
  }

  const peek = () => source[i]
  const take = () => source[i++]

  const parseString = (): string => {
    if (take() !== '"') throw new Error('expected string')
    let out = ''
    while (i < source.length) {
      const ch = take()
      if (ch === '"') return out
      if (ch === '\\') {
        const esc = take()
        switch (esc) {
          case '"':
          case '\\':
          case '/':
            out += esc
            break
          case 'b': out += '\b'; break
          case 'f': out += '\f'; break
          case 'n': out += '\n'; break
          case 'r': out += '\r'; break
          case 't': out += '\t'; break
          case 'u': {
            const hex = source.slice(i, i + 4)
            i += 4
            out += String.fromCharCode(parseInt(hex, 16) || 0)
            break
          }
          default:
            out += esc ?? ''
        }
      } else {
        out += ch
      }
    }
    throw new Error('unterminated string')
  }

  const parsePrimitive = () => {
    if (source.startsWith('true', i)) { i += 4; return }
    if (source.startsWith('false', i)) { i += 5; return }
    if (source.startsWith('null', i)) { i += 4; return }
    const start = i
    if (source[i] === '-') i++
    while (i < source.length && isNumberChar(source[i])) i++
    if (i === start || (source[start] === '-' && i === start + 1)) throw new Error('bad number')
  }

  const record = (path: string, start: number, end: number) => {
    const safeEnd = Math.max(start, end)
    const startPos = indexToLineCol(lineStarts, start, source.length)
    const endPos = indexToLineCol(lineStarts, Math.max(start, safeEnd - 1), source.length)
    ranges.set(path, {
      startOffset: start,
      endOffset: safeEnd,
      startLine: startPos.line,
      startColumn: startPos.column,
      endLine: endPos.line,
      // end column is exclusive for Monaco (point after last char)
      endColumn: endPos.column + 1,
    })
  }

  const parseValue = (path: string): void => {
    skipWs()
    const start = i
    const ch = peek()
    if (ch === '{') parseObject(path)
    else if (ch === '[') parseArray(path)
    else if (ch === '"') { parseString() }
    else parsePrimitive()
    record(path, start, i)
  }

  const parseObject = (path: string) => {
    if (take() !== '{') throw new Error('expected {')
    skipWs()
    if (peek() === '}') { take(); return }
    while (i < source.length) {
      skipWs()
      const entryStart = i
      const key = parseString()
      skipWs()
      if (take() !== ':') throw new Error('expected :')
      const childPath = path === '$' ? `$.${key}` : `${path}.${key}`
      parseValue(childPath)
      // Include trailing comma in the property block when present (one visual block).
      skipWs()
      let entryEnd = i
      if (peek() === ',') {
        take()
        entryEnd = i
        skipWs()
        record(childPath, entryStart, entryEnd)
        if (peek() === '}') { take(); return }
        continue
      }
      record(childPath, entryStart, entryEnd)
      if (peek() === '}') { take(); return }
      throw new Error('expected , or }')
    }
    throw new Error('unterminated object')
  }

  const parseArray = (path: string) => {
    if (take() !== '[') throw new Error('expected [')
    skipWs()
    if (peek() === ']') { take(); return }
    let index = 0
    while (i < source.length) {
      const childPath = `${path}[${index}]`
      const elStart = i
      parseValue(childPath)
      skipWs()
      let elEnd = i
      if (peek() === ',') {
        take()
        elEnd = i
        skipWs()
        record(childPath, elStart, elEnd)
        index++
        if (peek() === ']') { take(); return }
        continue
      }
      record(childPath, elStart, elEnd)
      if (peek() === ']') { take(); return }
      throw new Error('expected , or ]')
    }
    throw new Error('unterminated array')
  }

  try {
    parseValue('$')
    skipWs()
    return ranges
  } catch {
    return null
  }
}

function rangeToHighlight(range: JsonPathRange): JsonHighlightRange {
  return {
    startLineNumber: range.startLine,
    startColumn: range.startColumn,
    endLineNumber: range.endLine,
    endColumn: range.endColumn,
  }
}

/** Merge overlapping / adjacent ranges into fewer visual blocks. */
export function mergeHighlightRanges(ranges: JsonHighlightRange[]): JsonHighlightRange[] {
  if (ranges.length === 0) return []
  const sorted = [...ranges].sort((a, b) =>
    a.startLineNumber - b.startLineNumber ||
    a.startColumn - b.startColumn ||
    a.endLineNumber - b.endLineNumber ||
    a.endColumn - b.endColumn,
  )
  const out: JsonHighlightRange[] = [{ ...sorted[0]! }]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!
    const prev = out[out.length - 1]!
    const sameLineTouch =
      prev.endLineNumber === cur.startLineNumber &&
      cur.startColumn <= prev.endColumn + 1
    const multiLineOverlap =
      cur.startLineNumber < prev.endLineNumber ||
      (cur.startLineNumber === prev.endLineNumber && cur.startColumn <= prev.endColumn + 1)
    if (sameLineTouch || multiLineOverlap) {
      if (
        cur.endLineNumber > prev.endLineNumber ||
        (cur.endLineNumber === prev.endLineNumber && cur.endColumn > prev.endColumn)
      ) {
        prev.endLineNumber = cur.endLineNumber
        prev.endColumn = cur.endColumn
      }
    } else {
      out.push({ ...cur })
    }
  }
  return out
}

function pushRange(
  lines: Set<number>,
  ranges: JsonHighlightRange[],
  range: JsonPathRange | undefined,
) {
  if (!range) return
  for (let line = range.startLine; line <= range.endLine; line++) lines.add(line)
  ranges.push(rangeToHighlight(range))
}

/**
 * JSON mode highlights on the user's original text (no auto-format).
 * Returns character-range blocks for precise inline/multi-line decoration.
 * Returns null when either side is not parseable as JSON.
 */
export function computeJsonLineHighlights(
  leftText: string,
  rightText: string,
): {
  leftHighlights: number[]
  rightHighlights: number[]
  leftRanges: JsonHighlightRange[]
  rightRanges: JsonHighlightRange[]
  changes: JsonDiffChange[]
  pathHighlights: Array<{ kind: JsonDiffChange['kind']; left?: JsonHighlightRange; right?: JsonHighlightRange }>
} | null {
  const leftParsed = parseJson(leftText)
  const rightParsed = parseJson(rightText)
  if (!leftParsed.ok || !rightParsed.ok || leftParsed.value == null || rightParsed.value == null) {
    return null
  }

  const changes = computeJsonDiff(leftParsed.value, rightParsed.value)
  const leftMap = buildJsonPathLineMap(leftText)
  const rightMap = buildJsonPathLineMap(rightText)
  if (!leftMap || !rightMap) return null

  const leftLines = new Set<number>()
  const rightLines = new Set<number>()
  const leftRangesRaw: JsonHighlightRange[] = []
  const rightRangesRaw: JsonHighlightRange[] = []

  for (const change of changes) {
    if (change.kind === 'removed' || change.kind === 'changed') {
      pushRange(leftLines, leftRangesRaw, leftMap.get(change.path))
    }
    if (change.kind === 'added' || change.kind === 'changed') {
      pushRange(rightLines, rightRangesRaw, rightMap.get(change.path))
    }
  }

  return {
    leftHighlights: [...leftLines].sort((a, b) => a - b),
    rightHighlights: [...rightLines].sort((a, b) => a - b),
    pathHighlights: changes.map(change => {
      const left = change.kind !== 'added' ? leftMap.get(change.path) : undefined
      const right = change.kind !== 'removed' ? rightMap.get(change.path) : undefined
      return { kind: change.kind, left: left && rangeToHighlight(left), right: right && rangeToHighlight(right) }
    }),
    leftRanges: mergeHighlightRanges(leftRangesRaw),
    rightRanges: mergeHighlightRanges(rightRangesRaw),
    changes,
  }
}
