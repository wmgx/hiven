import { getPluginHostSdk, type RasterInfo } from '@hiven/plugin'

const bad = (): never => { throw new Error('invalid') }

export function parseImageBase64(text: string): { bytes: Uint8Array; info: RasterInfo } {
  const { inspectRaster, MAX_IMAGE_BYTES } = getPluginHostSdk().kits.raster
  if (text.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 256) throw new Error('size')
  const input = text.trim()
  let encoded = input
  let mime: string | undefined
  if (input.startsWith('data:')) {
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/i.exec(input)
    if (!match) return bad()
    mime = match[1]
    encoded = match[2]
  }
  encoded = encoded.replace(/[\r\n\t ]/g, '')
  if (!encoded || encoded.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(encoded)) return bad()
  const padding = encoded.indexOf('=')
  if (padding !== -1 && (padding < encoded.length - 2 || !/^={1,2}$/.test(encoded.slice(padding)))) return bad()
  const binary = atob(encoded)
  if (btoa(binary) !== encoded) return bad()
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return { bytes, info: inspectRaster(bytes, mime) }
}
