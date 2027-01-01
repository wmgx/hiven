import { getPluginHostSdk } from '@hiven/plugin'

/** Lossless JSON helpers come from the host SDK, so int64 and long decimals keep their digits. */
export function parseJsonLossless(text: string): unknown {
  return getPluginHostSdk().kits.textTransforms.parseJsonLossless(text)
}

export function stringifyJsonLossless(value: unknown, indent?: number | string): string {
  return getPluginHostSdk().kits.textTransforms.stringifyJsonLossless(value, indent)
}

export function isLosslessMarker(value: unknown): value is string {
  return getPluginHostSdk().kits.textTransforms.isLosslessNumber(value)
}

export function markerText(value: string): string {
  return getPluginHostSdk().kits.textTransforms.unwrapLosslessNumber(value) ?? value
}
