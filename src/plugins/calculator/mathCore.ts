import BigNumber from 'bignumber.js'

// ─── Safe Math Parser ────────────────────────────────────────────────────────
// A small recursive descent parser for arithmetic expressions.
// Supports decimals, variables, common one-argument functions and integer powers.

const MAX_EXPRESSION_LENGTH = 1000
const MAX_ABS_EXPONENT = 1000
const MAX_RESULT_DIGITS = 10_000
const MAX_SERIALIZED_VALUE_LENGTH = MAX_RESULT_DIGITS + 3

function isManageable(value: BigNumber): boolean {
  const digits = value.precision() ?? 0
  const exponent = value.e ?? 0
  return value.isFinite()
    && Math.max(digits, digits - exponent, exponent + 1) <= MAX_RESULT_DIGITS
}

type Token =
  | { type: 'number'; value: BigNumber }
  | { type: 'identifier'; value: string }
  | { type: 'op'; value: string }
  | { type: 'paren'; value: '(' | ')' }
  | { type: 'percent' }

function tokenize(expr: string): Token[] | null {
  const tokens: Token[] = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (ch === ' ' || ch === '\t') {
      i++
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch })
      i++
      continue
    }
    if (ch === '*' && expr[i + 1] === '*') {
      tokens.push({ type: 'op', value: '^' })
      i += 2
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^') {
      tokens.push({ type: 'op', value: ch })
      i++
      continue
    }
    if (ch === '%') {
      tokens.push({ type: 'percent' })
      i++
      continue
    }
    if (/[0-9.]/.test(ch)) {
      const match = expr.slice(i).match(/^(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)/)
      if (!match) return null
      const numStr = match[0]
      i += numStr.length
      const num = new BigNumber(numStr.replaceAll(',', ''))
      if (num.isNaN()) return null
      tokens.push({ type: 'number', value: num })
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = expr.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/)
      if (!match) return null
      tokens.push({ type: 'identifier', value: match[0] })
      i += match[0].length
      continue
    }
    // Unknown character
    return null
  }
  return tokens.length > 0 ? tokens : null
}

// Recursive descent parser: expr → term ((+|-) term)*
// term → unary ((*|/) unary)*
// unary → (+|-) unary | power
// power → factor (^ unary)?
// factor → (NUMBER | VARIABLE | FUNCTION(expr) | '(' expr ')') %?

function parse(tokens: Token[], variables: ReadonlyMap<string, string>): BigNumber | null {
  let pos = 0

  function peek(): Token | undefined {
    return tokens[pos]
  }

  function consume(): Token {
    return tokens[pos++]
  }

  function parseExpr(): BigNumber | null {
    let left = parseTerm()
    if (left === null) return null
    while (true) {
      const token = peek()
      if (token?.type !== 'op' || (token.value !== '+' && token.value !== '-')) break
      const op = consume()
      if (op.type !== 'op') return null
      const right = parseTerm()
      if (right === null) return null
      left = op.value === '+' ? left.plus(right) : left.minus(right)
      if (!isManageable(left)) return null
    }
    return left
  }

  function parseTerm(): BigNumber | null {
    let left = parseUnary()
    if (left === null) return null
    while (true) {
      const token = peek()
      if (token?.type !== 'op' || (token.value !== '*' && token.value !== '/')) break
      const op = consume()
      if (op.type !== 'op') return null
      const right = parseUnary()
      if (right === null) return null
      if (op.value === '/') {
        if (right.isZero()) return null // division by zero
        left = left.div(right)
      } else {
        left = left.times(right)
      }
      if (!isManageable(left)) return null
    }
    return left
  }

  function parseUnary(): BigNumber | null {
    const t = peek()
    if (t?.type === 'op' && (t.value === '+' || t.value === '-')) {
      consume()
      const val = parseUnary()
      if (val === null) return null
      return t.value === '-' ? val.negated() : val
    }
    return parsePower()
  }

  function parsePower(): BigNumber | null {
    const base = parseFactor()
    if (base === null) return null
    const token = peek()
    if (token?.type !== 'op' || token.value !== '^') return base
    consume()
    const exponent = parseUnary()
    if (exponent === null || !exponent.isInteger() || exponent.abs().gt(MAX_ABS_EXPONENT)) return null
    const exponentNumber = exponent.toNumber()
    const powerCost = Math.max(Math.abs(base.e ?? 0) + 1, base.precision() ?? 0) * Math.abs(exponentNumber)
    if (powerCost > MAX_RESULT_DIGITS) return null
    const result = base.pow(exponentNumber)
    return isManageable(result) ? result : null
  }

  function applyFunction(name: string, value: BigNumber): BigNumber | null {
    switch (name) {
      case 'sqrt': return value.isNegative() ? null : value.sqrt()
      case 'abs': return value.abs()
      case 'round': return value.integerValue(BigNumber.ROUND_HALF_UP)
      case 'floor': return value.integerValue(BigNumber.ROUND_FLOOR)
      case 'ceil': return value.integerValue(BigNumber.ROUND_CEIL)
      default: return null
    }
  }

  function parseFactor(): BigNumber | null {
    const t = peek()
    if (!t) return null

    let value: BigNumber | null = null

    if (t.type === 'number') {
      consume()
      value = t.value
    }

    if (t.type === 'identifier') {
      consume()
      const next = peek()
      if (next?.type === 'paren' && next.value === '(') {
        consume()
        const argument = parseExpr()
        const closing = peek()
        if (argument === null || closing?.type !== 'paren' || closing.value !== ')') return null
        consume()
        value = applyFunction(t.value, argument)
      } else {
        const raw = variables.get(t.value)
        if (raw === undefined || raw.length > MAX_SERIALIZED_VALUE_LENGTH) return null
        const resolved = new BigNumber(raw)
        if (!isManageable(resolved)) return null
        value = resolved
      }
    }

    if (t.type === 'paren' && t.value === '(') {
      consume() // consume '('
      value = parseExpr()
      if (value === null) return null
      const closing = peek()
      if (!closing || closing.type !== 'paren' || closing.value !== ')') return null
      consume() // consume ')'
    }

    if (value === null) return null
    if (peek()?.type === 'percent') {
      consume()
      value = value.div(100)
    }
    return isManageable(value) ? value : null
  }

  const result = parseExpr()
  if (result === null || pos !== tokens.length) return null
  return result
}

function formatBigNumber(value: BigNumber): string {
  if (value.isZero()) return '0'
  // Tiny non-zero results keep significant digits instead of rounding up to 1e-10 or down to 0.
  const rounded = value.abs().lt('1e-10') ? value.precision(10) : value.decimalPlaces(10)
  return rounded
    .toFixed()
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '')
}

function evaluateExpression(expr: string, variables: ReadonlyMap<string, string>): BigNumber | null {
  const trimmed = expr.trim()
  if (!trimmed || trimmed.length > MAX_EXPRESSION_LENGTH) return null
  const tokens = tokenize(trimmed)
  if (!tokens) return null
  try {
    const result = parse(tokens, variables)
    return result !== null && isManageable(result) ? result : null
  } catch {
    return null
  }
}

export function calculateValue(expr: string, variables: ReadonlyMap<string, string> = new Map()): string | null {
  return evaluateExpression(expr, variables)?.toFixed() ?? null
}

export function calculateExpression(expr: string, variables: ReadonlyMap<string, string> = new Map()): string | null {
  const result = evaluateExpression(expr, variables)
  return result === null ? null : formatBigNumber(result)
}

/** Dates, phone numbers and ids: digits joined by `-` with no spaces (1-2-3, 2024-01-15, 010-1234). */
function looksLikeDashedNumber(text: string): boolean {
  if (!/^\d+(?:-\d+)+$/.test(text)) return false
  const groups = text.split('-')
  return groups.length > 2 || groups.some((group) => group.length > 1 && group.startsWith('0'))
}

export function safeCalculate(expr: string): string | null {
  const trimmed = expr.trim()
  // Launcher suggestions only activate for formulas and avoid timestamp-like text.
  if (!/[+\-*/%^()]/.test(trimmed) || /^\d{10,13}$/.test(trimmed)) return null
  if (looksLikeDashedNumber(trimmed)) return null
  return calculateExpression(trimmed)
}

export function calculateFormulaLines(text: string): string {
  const lines = text.split(/\r?\n/)
  const results: string[] = []
  let stopped = false

  for (const line of lines) {
    if (stopped) {
      results.push(line)
      continue
    }

    const trimmed = line.trim()
    const hasTrailingEquals = trimmed.endsWith('=')
    if (trimmed.includes('=') && !hasTrailingEquals) {
      results.push(line)
      continue
    }

    const formulaText = hasTrailingEquals ? line.slice(0, line.lastIndexOf('=')).trimEnd() : line
    const result = safeCalculate(formulaText.trim())
    if (result === null) {
      stopped = true
      results.push(line)
      continue
    }

    results.push(`${formulaText} = ${result}`)
  }

  return results.join('\n')
}

export function sumNumericTokens(text: string): string {
  const tokens = text.match(/(?<![\w.])-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\w.])/g) ?? []
  const nums = tokens
    .map((token: string) => new BigNumber(token.replaceAll(',', '')))
    .filter((num: BigNumber) => !num.isNaN())

  if (nums.length === 0) return '0'
  return nums.reduce((acc: BigNumber, num: BigNumber) => acc.plus(num), new BigNumber(0)).toFixed()
}

export type BaseConversionMode = 'dec2hex' | 'hex2dec' | 'dec2bin' | 'bin2dec'

export class BaseConversionError extends Error {
  readonly kind: 'missing' | 'decimal' | 'hex' | 'binary'
  readonly value: string

  constructor(kind: 'missing' | 'decimal' | 'hex' | 'binary', value: string) {
    super(`${kind}: ${value}`)
    this.kind = kind
    this.value = value
  }
}

function parseSignedBaseInteger(raw: string, radix: 2 | 10 | 16): bigint {
  const trimmed = raw.trim()
  const sign = trimmed.startsWith('-') ? -1n : 1n
  const unsigned = trimmed.replace(/^[+-]/, '')
  if (!unsigned) throw new BaseConversionError('missing', raw)

  if (radix === 10) {
    if (!/^\d+$/.test(unsigned)) throw new BaseConversionError('decimal', raw)
    return sign * BigInt(unsigned)
  }

  if (radix === 16) {
    const digits = unsigned.replace(/^0x/i, '')
    if (!/^[0-9a-f]+$/i.test(digits)) throw new BaseConversionError('hex', raw)
    return sign * BigInt(`0x${digits}`)
  }

  const digits = unsigned.replace(/^0b/i, '')
  if (!/^[01]+$/i.test(digits)) throw new BaseConversionError('binary', raw)
  return sign * BigInt(`0b${digits}`)
}

function convertBaseValue(value: string, mode: BaseConversionMode): string {
  switch (mode) {
    case 'dec2hex':
      return parseSignedBaseInteger(value, 10).toString(16).toUpperCase()
    case 'hex2dec':
      return parseSignedBaseInteger(value, 16).toString(10)
    case 'dec2bin':
      return parseSignedBaseInteger(value, 10).toString(2)
    case 'bin2dec':
      return parseSignedBaseInteger(value, 2).toString(10)
  }
}

export function convertBaseLines(text: string, mode: BaseConversionMode): string {
  return text.trim().split('\n').map((line) => convertBaseValue(line, mode)).join('\n')
}
