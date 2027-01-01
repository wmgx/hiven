import { getPluginHostSdk } from '@hiven/plugin'

export const MAX_IMAGE_BYTES = getPluginHostSdk().kits.raster.MAX_IMAGE_BYTES

export type Point = { x: number; y: number }
export type RedactionRect = { x: number; y: number; width: number; height: number }
export type RedactionStyle = 'solid' | 'mosaic' | 'blur'

/** Cover every touched source pixel, regardless of CSS scale or device pixel ratio. */
export function redactionRect(a: Point, b: Point, width: number, height: number): RedactionRect | null {
  if (![a.x, a.y, b.x, b.y, width, height].every(Number.isFinite) || a.x === b.x || a.y === b.y) return null
  const x = Math.max(0, Math.min(width, Math.floor(Math.min(a.x, b.x))))
  const y = Math.max(0, Math.min(height, Math.floor(Math.min(a.y, b.y))))
  const right = Math.max(0, Math.min(width, Math.ceil(Math.max(a.x, b.x))))
  const bottom = Math.max(0, Math.min(height, Math.ceil(Math.max(a.y, b.y))))
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

export async function loadRedactionImage(bytes: Uint8Array, signal: AbortSignal, mime?: string): Promise<HTMLCanvasElement> {
  const { decodeRaster, inspectRaster } = getPluginHostSdk().kits.raster
  const decoded = await decodeRaster(bytes, inspectRaster(bytes, mime), signal)
  const image = new Image()
  image.src = decoded.preview
  await image.decode()
  if (signal.aborted) throw new Error('cancelled')
  const canvas = document.createElement('canvas')
  // Canonical PNG dimensions already include EXIF orientation.
  canvas.width = image.naturalWidth; canvas.height = image.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('invalid')
  ctx.drawImage(image, 0, 0)
  image.src = ''
  return canvas
}

function paintMosaic(ctx: CanvasRenderingContext2D, original: HTMLCanvasElement, rect: RedactionRect) {
  const block = Math.max(8, Math.round(Math.min(rect.width, rect.height) / 6))
  const cols = Math.max(1, Math.ceil(rect.width / block))
  const rows = Math.max(1, Math.ceil(rect.height / block))
  const scratch = document.createElement('canvas')
  scratch.width = cols
  scratch.height = rows
  const sctx = scratch.getContext('2d')
  if (!sctx) {
    ctx.fillStyle = '#000000'
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height)
    return
  }
  sctx.imageSmoothingEnabled = true
  sctx.drawImage(original, rect.x, rect.y, rect.width, rect.height, 0, 0, cols, rows)
  ctx.save()
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(scratch, 0, 0, cols, rows, rect.x, rect.y, rect.width, rect.height)
  ctx.restore()
  scratch.width = 0
  scratch.height = 0
}

function paintBlur(ctx: CanvasRenderingContext2D, original: HTMLCanvasElement, rect: RedactionRect) {
  const radius = Math.max(10, Math.round(Math.min(rect.width, rect.height) / 4))
  ctx.save()
  ctx.beginPath()
  ctx.rect(rect.x, rect.y, rect.width, rect.height)
  ctx.clip()
  ctx.filter = `blur(${radius}px)`
  ctx.drawImage(original, 0, 0)
  ctx.filter = 'none'
  ctx.restore()
}

export function paintRedactions(
  canvas: HTMLCanvasElement,
  original: HTMLCanvasElement,
  rectangles: readonly RedactionRect[],
  style: RedactionStyle = 'solid',
) {
  if (canvas.width !== original.width) canvas.width = original.width
  if (canvas.height !== original.height) canvas.height = original.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('invalid')
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(original, 0, 0)
  for (const rect of rectangles) {
    if (style === 'mosaic') paintMosaic(ctx, original, rect)
    else if (style === 'blur') paintBlur(ctx, original, rect)
    else {
      ctx.fillStyle = '#000000'
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height)
    }
  }
}

/** Fresh flattened pixels only: no original file bytes, EXIF or editable layers. */
export async function exportRedactions(
  original: HTMLCanvasElement,
  rectangles: readonly RedactionRect[],
  signal: AbortSignal,
  style: RedactionStyle = 'solid',
) {
  const canvas = document.createElement('canvas')
  try {
    paintRedactions(canvas, original, rectangles, style)
    return await getPluginHostSdk().kits.raster.canvasToPngBytes(canvas, signal)
  } finally { canvas.width = 0; canvas.height = 0 }
}
