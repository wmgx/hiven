export const MAX_NATIVE_IMAGE_DIMENSION = 8192
export const MAX_NATIVE_IMAGE_PIXELS = 16 * 1024 * 1024

export function isValidNativeImageSize(width: number, height: number): boolean {
  return Number.isSafeInteger(width)
    && Number.isSafeInteger(height)
    && width > 0
    && height > 0
    && width <= MAX_NATIVE_IMAGE_DIMENSION
    && height <= MAX_NATIVE_IMAGE_DIMENSION
    && width * height <= MAX_NATIVE_IMAGE_PIXELS
}

/** Always release the native ResourceTable entry, including failed/cancelled reads. */
export async function withImageHandle<H extends { close(): Promise<void> }, T>(
  handle: H,
  consume: (handle: H) => Promise<T>,
): Promise<T> {
  try {
    return await consume(handle)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** Render validated RGBA bytes onto an offscreen canvas and guarantee GPU backing release. */
export async function renderRgbaToCanvas<T>(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  encode: (canvas: HTMLCanvasElement) => Promise<T>,
): Promise<T | null> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  try {
    const context = canvas.getContext('2d')
    if (!context) return null
    const clamped = new Uint8ClampedArray(rgba)
    context.putImageData(new ImageData(clamped, width, height), 0, 0)
    return await encode(canvas)
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}
