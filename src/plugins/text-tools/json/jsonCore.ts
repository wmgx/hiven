import { inferJsonType, JsonTypeInferenceError } from './jsonTypeInference'
import jsYaml from 'js-yaml'
import { parseUrlQuery, UrlQueryError } from './urlQueryCore'
import { getPluginHostSdk } from '@hiven/plugin'
import {
  escapeJsonString,
  evaluateJsonExpression,
  isJson,
  isQueryString,
  jsonCompact,
  JsonCoreError,
  type JsonCoreErrorCode,
  jsonPrettify,
  jsonToQueryString,
  queryStringToJson,
  sortKeys,
  unescapeJsonString,
} from './jsonLight'

export {
  escapeJsonString,
  evaluateJsonExpression,
  isJson,
  isQueryString,
  jsonCompact,
  JsonCoreError,
  type JsonCoreErrorCode,
  jsonPrettify,
  jsonToQueryString,
  queryStringToJson,
  sortKeys,
  unescapeJsonString,
}

function textTransforms() {
  return getPluginHostSdk().kits.textTransforms
}

export type JsonOperation =
  | 'typescript'
  | 'format'
  | 'compact'
  | 'url-query-edit'
  | 'query-to-json'
  | 'json-to-query'
  | 'escape'
  | 'unescape'
  | 'expression'
  | 'yaml-to-json'
  | 'json-to-yaml'

export type JsonProcessOptions = {
  operation: JsonOperation
  indent?: number
  sortKeys?: boolean
  expression?: string
}

export type JsonProcessResult =
  | { ok: true; output: string }
  | { ok: false; message: string; code?: JsonCoreErrorCode }

// Integers beyond 2^53 become lossless markers so the original digits reach the JSON output.
const DEFAULT_INT = (jsYaml as unknown as { types: { int: { resolve: (data: string) => boolean; construct: (data: string) => number } } }).types.int
const LOSSLESS_INT = new jsYaml.Type('tag:yaml.org,2002:int', {
  kind: 'scalar',
  resolve: DEFAULT_INT.resolve,
  construct(data: string) {
    const value = DEFAULT_INT.construct(data) as number
    const plain = data.replace(/_/g, '').replace(/^\+/, '')
    return !Number.isSafeInteger(value) && /^-?\d+$/.test(plain) ? textTransforms().parseJsonLossless(plain) : value
  },
})
const YAML_SCHEMA = jsYaml.JSON_SCHEMA.extend({ implicit: [LOSSLESS_INT] })

export function yamlToJson(text: string, indent = 2): string {
  const value = jsYaml.load(text, { schema: YAML_SCHEMA })
  assertFinite(value)
  return textTransforms().stringifyJsonLossless(value ?? null, indent)
}

function assertFinite(value: unknown): void {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new JsonCoreError('finiteNumberRequired')
  if (value && typeof value === 'object') Object.values(value).forEach(assertFinite)
}

const LOSSLESS_NUMBER_MARKER_RE = new RegExp(`(["'])\\\\?(?:x01|u0001|${String.fromCharCode(1)})N([^"'\\n]*)\\1`, 'g')

export function jsonToYaml(text: string, indent = 2): string {
  const dumped = jsYaml.dump(textTransforms().parseJsonLossless(text), { schema: jsYaml.JSON_SCHEMA, indent })
  // Lossless markers are dumped as quoted strings; write them back as plain numbers.
  return dumped.replace(LOSSLESS_NUMBER_MARKER_RE, '$2')
}

export function processJson(text: string, options: JsonProcessOptions): JsonProcessResult {
  if (!text) return { ok: true, output: '' }
  if (!text.trim() && options.operation !== 'escape') return { ok: true, output: '' }
  try {
    switch (options.operation) {
      case 'typescript':
        return { ok: true, output: inferJsonType(text) }
      case 'format':
        return { ok: true, output: jsonPrettify(text, options.indent ?? 2, options.sortKeys === true) }
      case 'compact':
        return { ok: true, output: jsonCompact(text) }
      case 'url-query-edit':
        parseUrlQuery(text)
        return { ok: true, output: text }
      case 'query-to-json':
        return { ok: true, output: queryStringToJson(text) }
      case 'json-to-query':
        return { ok: true, output: jsonToQueryString(text) }
      case 'escape':
        return { ok: true, output: escapeJsonString(text) }
      case 'unescape':
        return { ok: true, output: unescapeJsonString(text) }
      case 'expression':
        return { ok: true, output: evaluateJsonExpression(text, options.expression ?? '') }
      case 'yaml-to-json':
        return { ok: true, output: yamlToJson(text, options.indent ?? 2) }
      case 'json-to-yaml':
        return { ok: true, output: jsonToYaml(text, options.indent ?? 2) }
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      code: error instanceof JsonCoreError || error instanceof UrlQueryError || error instanceof JsonTypeInferenceError ? error.code : undefined,
    }
  }
}
