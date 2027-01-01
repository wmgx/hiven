// ─── Crypto helpers ───────────────────────────────────────────────────────────

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return bytes
}

function randomUint32(): number {
  const buf = randomBytes(4)
  return ((buf[0]! << 24) | (buf[1]! << 16) | (buf[2]! << 8) | buf[3]!) >>> 0
}

/** Inclusive integer in [min, max]. Spans up to 2^53 are supported. */
export function randomInt(min: number, max: number): number {
  if (!Number.isFinite(min) || !Number.isFinite(max)) throw new Error('RANGE')
  const lo = Math.ceil(Math.min(min, max))
  const hi = Math.floor(Math.max(min, max))
  if (hi < lo) throw new Error('RANGE')
  const span = hi - lo + 1
  if (!Number.isSafeInteger(span)) throw new Error('RANGE')
  if (span <= 0x100000000) {
    // Rejection sampling to avoid modulo bias
    const maxUnbiased = Math.floor(0x100000000 / span) * span
    let x: number
    do {
      x = randomUint32()
    } while (x >= maxUnbiased)
    return lo + (x % span)
  }
  // Wide spans: 64-bit rejection sampling with BigInt
  const bigSpan = BigInt(span)
  const limit = (1n << 64n) - ((1n << 64n) % bigSpan)
  let r: bigint
  do {
    r = (BigInt(randomUint32()) << 32n) | BigInt(randomUint32())
  } while (r >= limit)
  return lo + Number(r % bigSpan)
}

export function randomFloat(min: number, max: number, decimals: number): string {
  if (!Number.isFinite(min) || !Number.isFinite(max)) throw new Error('RANGE')
  const lo = Math.min(min, max)
  const hi = Math.max(min, max)
  const buf = randomBytes(4)
  const unit = (((buf[0]! << 24) | (buf[1]! << 16) | (buf[2]! << 8) | buf[3]!) >>> 0) / 0x100000000
  const value = lo + unit * (hi - lo)
  const places = Math.max(0, Math.min(12, Math.floor(decimals)))
  return value.toFixed(places)
}

const CHARSETS: Record<string, string> = {
  alphanumeric: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  alpha: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
  numeric: '0123456789',
  hex: '0123456789abcdef',
  base64url: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
  symbols: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*_-+=?',
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
}

export function randomString(length: number, charsetKey: string): string {
  const charset = CHARSETS[charsetKey] ?? CHARSETS.alphanumeric!
  if (length < 1 || length > 1024) throw new Error('LENGTH')
  let out = ''
  for (let i = 0; i < length; i++) {
    out += charset[randomInt(0, charset.length - 1)]
  }
  return out
}

export function randomUuid(): string {
  // RFC 4122 v4 via Web Crypto when available
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function randomPassword(length: number, includeSymbols = true): string {
  // Ensure at least one of each class when length >= 4
  const lower = 'abcdefghijklmnopqrstuvwxyz'
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const digits = '0123456789'
  const symbols = '!@#$%^&*_-+=?'
  const all = includeSymbols ? lower + upper + digits + symbols : lower + upper + digits
  if (length < 1 || length > 1024) throw new Error('LENGTH')

  const picks: string[] = []
  if (length >= 4) {
    picks.push(lower[randomInt(0, lower.length - 1)]!)
    picks.push(upper[randomInt(0, upper.length - 1)]!)
    picks.push(digits[randomInt(0, digits.length - 1)]!)
    if (includeSymbols) picks.push(symbols[randomInt(0, symbols.length - 1)]!)
  }
  while (picks.length < length) {
    picks.push(all[randomInt(0, all.length - 1)]!)
  }
  // Fisher–Yates shuffle
  for (let i = picks.length - 1; i > 0; i--) {
    const j = randomInt(0, i)
    ;[picks[i], picks[j]] = [picks[j]!, picks[i]!]
  }
  return picks.join('')
}

export function randomHex(byteCount: number): string {
  if (byteCount < 1 || byteCount > 1024) throw new Error('BYTES')
  return Array.from(randomBytes(byteCount), (b) => b.toString(16).padStart(2, '0')).join('')
}

export function randomColor(): string {
  return `#${randomHex(3)}`
}

export function randomBoolean(): string {
  return randomInt(0, 1) === 1 ? 'true' : 'false'
}

// ─── Param helpers ────────────────────────────────────────────────────────────

export function asNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return fallback
}

export function asInt(value: unknown, fallback: number): number {
  return Math.trunc(asNumber(value, fallback))
}

export function parseCount(value: unknown): number {
  const n = asInt(value, 1)
  if (n < 1 || n > 100) throw new Error('COUNT')
  return n
}

export function toolErrorMessage(t: (key: string, params?: Record<string, string | number>) => string, e: unknown): string {
  const code = e instanceof Error ? e.message : ''
  if (code === 'COUNT') return t('error.count')
  if (code === 'RANGE') return t('error.range')
  if (code === 'LENGTH') return t('error.length')
  if (code === 'BYTES') return t('error.bytes')
  return t('error.generate', { message: code })
}

export function multi(count: number, gen: () => string): string {
  if (count === 1) return gen()
  const lines: string[] = []
  for (let i = 0; i < count; i++) lines.push(gen())
  return lines.join('\n')
}

