import { getPluginHostSdk } from '@hiven/plugin'

export function urlEncode(text: string): string {
  return getPluginHostSdk().kits.textTransforms.urlEncode(text)
}

/** Form-style decoding: `+` is a space; a literal plus travels as %2B. */
export function urlDecode(text: string): string {
  return decodeURIComponent(text.trim().replace(/\+/g, ' '))
}

/** Coded failures so surfaces can show localized text instead of engine messages. */
export class EncodeDecodeError extends Error {
  readonly code: 'jwt' | 'base64' | 'url'
  constructor(code: 'jwt' | 'base64' | 'url') { super(code); this.code = code }
}

/** Maps any conversion failure onto an i18n key (`error.<code>`), falling back to the generic one. */
export function conversionErrorKey(error: unknown): string {
  if (error instanceof EncodeDecodeError) return `error.${error.code}`
  if (error instanceof URIError) return 'error.url'
  return 'error.invalid'
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export function base64Encode(text: string): string {
  const bytes = utf8Encoder.encode(text)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

/** Accepts standard and URL-safe alphabets, with or without padding and line breaks. */
export function base64Decode(text: string): string {
  const compact = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+$/.test(compact)) throw new EncodeDecodeError('base64')
  try {
    const binary = atob(compact + '='.repeat((4 - compact.length % 4) % 4))
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    return utf8Decoder.decode(bytes)
  } catch {
    throw new EncodeDecodeError('base64')
  }
}

export function htmlEncode(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

/** One pass, so `&amp;lt;` becomes `&lt;` and is never decoded twice. */
export function htmlDecode(text: string): string {
  return text.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/g, (entity, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED_ENTITIES[name]
    const code = dec !== undefined ? Number(dec) : parseInt(hex!, 16)
    const valid = Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
    return valid ? String.fromCodePoint(code) : entity
  })
}

export function escapeSlashes(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
}

export function unescapeSlashes(text: string): string {
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t' }
  return text.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|([nrt"'\\]))/g, (match, braced?: string, fixed?: string, character?: string) => {
    if (character) return escapes[character] ?? character
    const code = parseInt((braced ?? fixed)!, 16)
    return code <= 0x10ffff ? String.fromCodePoint(code) : match
  })
}

export function decodeJwt(text: string): string {
  const parts = text.trim().split('.')
  if (parts.length !== 3) throw new EncodeDecodeError('jwt')
  const decode = (segment: string) => {
    const padded = segment + '='.repeat((4 - segment.length % 4) % 4)
    try {
      const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
      return JSON.parse(utf8Decoder.decode(bytes))
    } catch {
      throw new EncodeDecodeError('jwt')
    }
  }
  return `// Header\n${JSON.stringify(decode(parts[0]), null, 2)}\n\n// Payload\n${JSON.stringify(decode(parts[1]), null, 2)}`
}

export function isUrlEncoded(text: string): boolean {
  return /%[0-9A-Fa-f]{2}/.test(text)
}

export function hasHtmlEntities(text: string): boolean {
  return /&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/i.test(text)
}

export function hasEscapeSequences(text: string): boolean {
  return /\\(?:[nrt"'\\]|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]{1,6}\})/.test(text)
}

export function isJwt(text: string): boolean {
  const value = text.trim()
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return false
  try {
    const headerSegment = value.split('.')[0] ?? ''
    if (headerSegment.length < 4) return false
    const padded = headerSegment + '='.repeat((4 - headerSegment.length % 4) % 4)
    const base64 = padded.replace(/-/g, '+').replace(/_/g, '/')
    const json = typeof Buffer !== 'undefined'
      ? Buffer.from(base64, 'base64').toString('utf8')
      : typeof atob === 'function' ? atob(base64) : ''
    const header = JSON.parse(json) as { alg?: unknown }
    return Boolean(header && typeof header === 'object' && typeof header.alg === 'string' && header.alg)
  } catch {
    return false
  }
}
