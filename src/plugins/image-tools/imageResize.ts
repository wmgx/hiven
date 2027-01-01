import { getPluginHostSdk } from '@hiven/plugin'

const { MAX_IMAGE_PIXELS, canvasToPngBytes } = getPluginHostSdk().kits.raster

export function resizeDimensions(value: string, sourceWidth: number, sourceHeight: number) {
  if (!/^[1-9]\d*$/.test(value) || ![sourceWidth, sourceHeight].every(Number.isSafeInteger)
    || sourceWidth < 1 || sourceHeight < 1 || sourceWidth > 8192 || sourceHeight > 8192
    || sourceWidth * sourceHeight > MAX_IMAGE_PIXELS) return null
  const width = Number(value)
  if (!Number.isSafeInteger(width) || width > sourceWidth) return null
  const exactHeight = sourceHeight * width / sourceWidth
  if (exactHeight < 1) return null
  const height = Math.round(exactHeight)
  return { width, height }
}

/** Resample the complete original into one fresh output buffer, never a prior result. */
export async function exportResizedImage(original: HTMLCanvasElement, width: string, signal: AbortSignal) {
  if (signal.aborted) throw new Error('cancelled')
  const size = resizeDimensions(width, original.width, original.height)
  if (!size) throw new Error('invalid')
  const canvas = document.createElement('canvas')
  try {
    canvas.width = size.width; canvas.height = size.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('invalid')
    context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high'
    context.drawImage(original, 0, 0, size.width, size.height)
    return await canvasToPngBytes(canvas, signal)
  } finally { canvas.width = 0; canvas.height = 0 }
}
