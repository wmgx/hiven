import { getPluginHostSdk } from '@hiven/plugin'
import { type UrlQueryErrorCode } from './urlQueryCore'

function textTransforms() {
  return getPluginHostSdk().kits.textTransforms
}

export function sortKeys(value: unknown): unknown {
  return textTransforms().sortKeys(value)
}

export type JsonCoreErrorCode =
  | UrlQueryErrorCode
  | 'typeDuplicateKey'
  | 'typeLimit'
  | 'typeInvalidJson'
  | 'queryDuplicateKey'
  | 'objectRequired'
  | 'stringRequired'
  | 'expressionRequired'
  | 'finiteNumberRequired'

export class JsonCoreError extends Error {
  readonly code: JsonCoreErrorCode

  constructor(code: JsonCoreErrorCode) {
    super(code)
    this.code = code
  }
}

export function jsonPrettify(text: string, indent = 2, shouldSort = false): string {
  return textTransforms().formatJson(text, indent, shouldSort)
}

export function jsonCompact(text: string): string {
  return textTransforms().compactJson(text)
}

export function queryStringToJson(text: string): string {
  const query = text.trim().replace(/^\?/, '')
  const params = new URLSearchParams(query)
  const keys = new Set<string>()
  for (const key of params.keys()) {
    if (keys.has(key)) throw new JsonCoreError('queryDuplicateKey')
    keys.add(key)
  }
  return JSON.stringify(Object.fromEntries(params), null, 2)
}

export function jsonToQueryString(text: string): string {
  const transforms = textTransforms()
  const value = transforms.parseJsonLossless(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new JsonCoreError('objectRequired')
  }
  const params = new URLSearchParams()
  for (const [key, entry] of Object.entries(value)) {
    // Scalars keep their plain text; nested values and lossless numbers are written as JSON text.
    params.set(key, typeof entry === 'string' && !transforms.isLosslessNumber(entry) ? entry : transforms.stringifyJsonLossless(entry))
  }
  return params.toString()
}

export function escapeJsonString(text: string): string {
  return JSON.stringify(text)
}

export function unescapeJsonString(text: string): string {
  const value = JSON.parse(text)
  if (typeof value !== 'string') throw new JsonCoreError('stringRequired')
  return value
}

/** Evaluate the existing JSON Tools expression syntax against parsed JSON. User-triggered only. */
export function evaluateJsonExpression(text: string, expression: string): string {
  const transforms = textTransforms()
  const data = transforms.parseJsonLossless(text)
  let expr = expression.trim()
  if (!expr) throw new JsonCoreError('expressionRequired')
  if (expr === '$') {
    if (typeof data === 'string' && !transforms.isLosslessNumber(data)) return data
    return transforms.stringifyJsonLossless(data, 2) || String(data)
  }
  if (expr.startsWith('$.') || expr.startsWith('$[')) expr = expr.slice(1)
  const fn = new Function(`"use strict"; return (this)${expr}`)
  const value = fn.call(data)
  if (typeof value === 'string' && !transforms.isLosslessNumber(value)) return value
  return transforms.stringifyJsonLossless(value, 2) || String(value)
}

export function isJson(text: string): boolean {
  const value = text.trim()
  if (!(value.startsWith('{') || value.startsWith('['))) return false
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}

export function isQueryString(text: string): boolean {
  const value = text.trim().replace(/^\?/, '')
  return /^[\w%+.-]+=[\w%+.*-]*(?:&[\w%+.-]+=[\w%+.*-]*)*$/.test(value)
}
