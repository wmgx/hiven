/**
 * Plugin Clipboard API — Host Implementation
 *
 * Provides clipboard read/write and a polling-based watch mechanism.
 * Uses the host's native clipboard commands in Tauri. The web Clipboard API is
 * only a non-Tauri fallback — never used for reads in the desktop webview.
 */

import type {
  ClipboardChange,
  ClipboardWatchOptions,
  PluginClipboardApi,
  PluginPermission,
  PluginPermissionSnapshot,
  PluginPrivateStorageApi,
} from './pluginTypes'
import { requirePluginPermissions } from './pluginPermissions'
import { isTauriClipboardRuntime, readNativeClipboardChangeCount, readNativeClipboardText, readHistoryClipboardText } from './nativeClipboard'
import { withImageHandle } from './nativeImageHandle'
import { createPluginClipboardImageReader, createPluginClipboardReadGuard, type PluginClipboardImageReadOwner } from './pluginClipboardImageRead'

type ClipboardImage = {
  bytes: Uint8Array
  contentType: string
  width?: number
  height?: number
}

type ClipboardImageSnapshot = {
  hashBytes: Uint8Array
  contentType: string
  width?: number
  height?: number
  /** Original image plus an optional downscaled preview for list thumbnails. */
  toStoredImage: () => Promise<ClipboardImage & { preview?: { bytes: Uint8Array; contentType: string } }>
}

/** Long edge of stored list previews (covers 2x displays for small thumbnails). */
const PREVIEW_MAX_SIDE = 256

async function readClipboardText(beforeRead?: () => void): Promise<string> {
  return readNativeClipboardText(beforeRead)
}

export async function writeClipboardText(text: string, options?: { sensitive?: boolean; signal?: AbortSignal }): Promise<void> {
  if (options?.signal?.aborted) return
  if (options?.sensitive) {
    // Fail closed: never fall back to an ordinary clipboard write for secrets.
    const { invoke } = await import('@tauri-apps/api/core')
    if (options?.signal?.aborted) return
    await invoke('clipboard_write_sensitive_text', { text })
    if (!options?.signal?.aborted) notifyClipboardActivity({ immediate: true })
    return
  }
  try {
    const { writeText } = await import('./nativeClipboard')
    await writeText(text, options?.signal)
    if (!options?.signal?.aborted) notifyClipboardActivity({ immediate: true })
  } catch (error) {
    if (options?.signal?.aborted) return
    // A web fallback cannot preserve native origin/privacy markers.
    if (isTauriClipboardRuntime()) throw error
    try {
      if (options?.signal?.aborted) return
      await navigator.clipboard.writeText(text)
      if (!options?.signal?.aborted) notifyClipboardActivity({ immediate: true })
    } catch (error) {
      console.warn('[plugin-clipboard] write failed:', error)
      throw error
    }
  }
}

async function decodeImageBytesToRgba(bytes: Uint8Array): Promise<{
  rgba: Uint8ClampedArray
  width: number
  height: number
}> {
  const blob = new Blob([bytes as BlobPart], { type: 'image/png' })
  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Cannot decode clipboard image without canvas context')
  context.drawImage(bitmap, 0, 0)
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height)
  bitmap.close()
  return { rgba: imageData.data, width: imageData.width, height: imageData.height }
}

async function writeClipboardImageViaClipboardItem(bytes: Uint8Array): Promise<void> {
  const ClipboardItemCtor = globalThis.ClipboardItem
  if (!navigator.clipboard?.write || !ClipboardItemCtor) {
    throw new Error('Image clipboard write is not supported in this environment')
  }
  const blob = new Blob([bytes as BlobPart], { type: 'image/png' })
  await navigator.clipboard.write([new ClipboardItemCtor({ 'image/png': blob })])
}

/** Write PNG (or other image) bytes to the system clipboard as an image, not as text. */
export async function writeClipboardImageBytes(bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  try {
    const { writeImage } = await import('./nativeClipboard')
    const { Image } = await import('@tauri-apps/api/image')
    if (signal?.aborted) return
    const write = async (image: InstanceType<typeof Image>) => {
      if (!signal?.aborted) await writeImage(image, signal)
    }
    try {
      await withImageHandle(await Image.fromBytes(bytes), write)
      if (!signal?.aborted) notifyClipboardActivity({ immediate: true })
      return
    } catch {
      if (signal?.aborted) return
      const decoded = await decodeImageBytesToRgba(bytes)
      if (signal?.aborted) return
      await withImageHandle(
        await Image.new(new Uint8Array(decoded.rgba), decoded.width, decoded.height),
        write,
      )
      if (!signal?.aborted) notifyClipboardActivity({ immediate: true })
      return
    }
  } catch (error) {
    if (signal?.aborted) return
    if (isTauriClipboardRuntime()) throw error
    // Native image write unavailable — browser ClipboardItem PNG.
  }

  if (signal?.aborted) return
  await writeClipboardImageViaClipboardItem(bytes)
  if (!signal?.aborted) notifyClipboardActivity({ immediate: true })
}

/** NSPasteboard changeCount; null when the platform cannot report one. */
function readClipboardChangeCount(): Promise<number | null> {
  return readNativeClipboardChangeCount()
}

export {
  NATIVE_CLIPBOARD_CHANGED_EVENT,
  CLIPBOARD_TICKER_ACTIVE_WINDOW_MS,
  CLIPBOARD_TICKER_IDLE_TIER_1_MS,
  CLIPBOARD_TICKER_IDLE_TIER_2_MS,
  CLIPBOARD_TICKER_IDLE_INTERVAL_1_MS,
  CLIPBOARD_TICKER_IDLE_INTERVAL_2_MS,
  computeClipboardPollIntervalMs,
  createClipboardChangeTicker,
  subscribeClipboardChangeTicks,
  notifyClipboardActivity,
  setClipboardTickerForeground,
  type ClipboardChangeTick,
  type ClipboardTickerSubscriberOptions,
  type ClipboardChangeTickerDeps,
} from './pluginClipboardWatcher'
import { notifyClipboardActivity, sharedClipboardChangeTicker } from './pluginClipboardWatcher'


async function readClipboardSourceApp(): Promise<string | undefined> {
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const appName = await invoke<string | null>('current_foreground_app_name')
    return appName?.trim() || undefined
  } catch {
    return undefined
  }
}

async function readClipboardImageSnapshot(): Promise<ClipboardImageSnapshot | null> {
  try {
    const { readImage } = await import('./nativeClipboard')
    // rgba() copies the pixels into JS, so the native handle can be released right away.
    const [rgba, size] = await withImageHandle(await readImage(), (image) =>
      Promise.all([image.rgba(), image.size()]))
    return {
      hashBytes: rgba,
      contentType: 'image/png',
      width: size.width,
      height: size.height,
      toStoredImage: async () => {
        const { bytes, preview } = await encodeRgbaAsPng(rgba, size.width, size.height)
        return { bytes, contentType: 'image/png', width: size.width, height: size.height, preview }
      },
    }
  } catch {
    // Native image read fails whenever the pasteboard has no image — the common
    // case. Do not fall through to navigator.clipboard.read() in Tauri: WebKit
    // shows a floating "Paste" permission chip on the focused launcher input.
    if (isTauriClipboardRuntime()) return null
  }

  if (!navigator.clipboard?.read) return null
  try {
    const items = await navigator.clipboard.read()
    for (const item of items) {
      const imageType = item.types.find((type) => type.startsWith('image/'))
      if (!imageType) continue
      const blob = await item.getType(imageType)
      const bytes = new Uint8Array(await blob.arrayBuffer())
      return {
        hashBytes: bytes,
        contentType: imageType,
        toStoredImage: async () => ({ bytes, contentType: imageType }),
      }
    }
  } catch {
    return null
  }
  return null
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result)
      else reject(new Error('Failed to encode clipboard image'))
    }, 'image/png')
  }).then(async (blob) => new Uint8Array(await blob.arrayBuffer()))
}

async function encodeRgbaAsPng(rgba: Uint8Array, width: number, height: number): Promise<{
  bytes: Uint8Array
  preview?: { bytes: Uint8Array; contentType: string }
}> {
  if (typeof document === 'undefined') {
    throw new Error('Cannot encode clipboard image without DOM canvas support')
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Cannot encode clipboard image without canvas context')
  context.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0)
  const bytes = await canvasToPng(canvas)
  // Small images are their own preview; only downscale when it saves real decode work.
  const scale = PREVIEW_MAX_SIDE / Math.max(width, height)
  if (scale >= 2 / 3) return { bytes }
  const previewCanvas = document.createElement('canvas')
  previewCanvas.width = Math.max(1, Math.round(width * scale))
  previewCanvas.height = Math.max(1, Math.round(height * scale))
  const previewContext = previewCanvas.getContext('2d')
  if (!previewContext) return { bytes }
  previewContext.imageSmoothingQuality = 'high'
  previewContext.drawImage(canvas, 0, 0, previewCanvas.width, previewCanvas.height)
  try {
    return { bytes, preview: { bytes: await canvasToPng(previewCanvas), contentType: 'image/png' } }
  } catch {
    return { bytes }
  } finally {
    canvas.width = 0
    canvas.height = 0
    previewCanvas.width = 0
    previewCanvas.height = 0
  }
}

function hashString(text: string): string {
  // Simple FNV-1a hash for change detection
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function hashBytes(bytes: Uint8Array): string {
  let hash = 2166136261
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function extractFilePaths(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  if (lines.length === 0) return []
  const looksLikePath = (line: string) =>
    line.startsWith('/') ||
    line.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(line) ||
    line.startsWith('\\\\')

  return lines.every(looksLikePath) ? lines : []
}

function fileNameForPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return normalized.split('/').filter(Boolean).pop() ?? path
}

function watchPermissions(options: ClipboardWatchOptions): PluginPermission[] {
  const required: PluginPermission[] = ['clipboard.watch']
  if (options.text !== false) required.push('clipboard.read')
  if (options.images) required.push('clipboard.image')
  if (options.files) required.push('clipboard.files')
  return required
}

export function createPluginClipboard(
  pluginId: string,
  permissions?: PluginPermissionSnapshot,
  storage?: PluginPrivateStorageApi,
  imageReadOwner?: PluginClipboardImageReadOwner,
): PluginClipboardApi {
  const requirePermissions = (required: PluginPermission[]) => {
    if (permissions) requirePluginPermissions(permissions, required)
  }
  const requireReadOwner = createPluginClipboardReadGuard(pluginId, permissions, imageReadOwner, ['clipboard.read'])

  return {
    readImage: createPluginClipboardImageReader(pluginId, permissions, imageReadOwner),
    async readText(options?: { signal?: AbortSignal }): Promise<string> {
      const requireCurrent = () => {
        if (options?.signal?.aborted) throw Object.assign(new Error('Clipboard text read was interrupted'), { name: 'AbortError' })
        requireReadOwner?.()
        requirePermissions(['clipboard.read'])
      }
      requireCurrent()
      const text = await readClipboardText(requireCurrent)
      requireCurrent()
      return text
    },

    async writeText(text: string, options?: { sensitive?: boolean; recordInHistory?: boolean; signal?: AbortSignal }): Promise<void> {
      if (options?.signal?.aborted) return
      requirePermissions(['clipboard.write'])
      if (options?.recordInHistory === false) {
        // Capability is declared in the plugin manifest (clipboard.history); sensitive text never qualifies.
        if (permissions?.['clipboard.history']?.granted !== true || options.sensitive) {
          throw new Error('History-preserving copy is restricted to plugins granted clipboard.history')
        }
        const { writeTextWithoutHistory } = await import('./nativeClipboard')
        await writeTextWithoutHistory(text, options?.signal)
        return
      }
      await writeClipboardText(text, options)
    },

    async writeImage(blobId: string, options?: { signal?: AbortSignal }): Promise<void> {
      const requireCurrent = () => {
        if (options?.signal?.aborted) throw Object.assign(new Error('Image copy was interrupted'), { name: 'AbortError' })
      }
      requireCurrent()
      requirePermissions(['clipboard.write', 'clipboard.image', 'storage.blob'])
      if (!storage) throw new Error('Image clipboard write requires plugin blob storage')
      const bytes = await storage.blob.get(blobId)
      requireCurrent()
      if (!bytes) throw new Error(`Blob not found: ${blobId}`)
      await writeClipboardImageBytes(bytes, options?.signal)
      requireCurrent()
    },

    async writeImageBytes(bytes: Uint8Array, options?: { signal?: AbortSignal }): Promise<void> {
      const requireCurrent = () => {
        if (options?.signal?.aborted) throw Object.assign(new Error('Image copy was interrupted'), { name: 'AbortError' })
      }
      requireCurrent()
      requirePermissions(['clipboard.write', 'clipboard.image'])
      await writeClipboardImageBytes(bytes, options?.signal)
      requireCurrent()
    },

    async writeFiles(paths: string[], options?: { signal?: AbortSignal }): Promise<void> {
      if (options?.signal?.aborted) return
      requirePermissions(['clipboard.write', 'clipboard.files'])
      await writeClipboardText(paths.join('\n'), { signal: options?.signal })
    },

    async watch(
      options: ClipboardWatchOptions,
      onChange: (change: ClipboardChange) => void | Promise<void>,
    ): Promise<() => void> {
      requirePermissions(watchPermissions(options))
      const pollInterval = options.pollIntervalMs ?? 1000
      const imagePollInterval = options.imagePollIntervalMs ?? Math.max(pollInterval, 3000)
      let lastTextHash = ''
      let lastImageHash = ''
      let lastImagePollAt = 0
      let polling = false
      let stopped = false
      // Serialize async onChange handlers so concurrent writes (addItem+prune) cannot interleave.
      let changeTail: Promise<unknown> = Promise.resolve()
      const emitChange = (change: ClipboardChange) => {
        sharedClipboardChangeTicker.notifyActivity({ immediate: false })
        changeTail = changeTail
          .then(() => Promise.resolve(onChange(change)))
          .catch((error) => {
            console.warn('[plugin-clipboard] onChange error:', error)
          })
      }

      const readWatchedText = permissions?.['clipboard.history']?.granted === true ? readHistoryClipboardText : readClipboardText

      const initialChangeCount = await readClipboardChangeCount()
      sharedClipboardChangeTicker.seedChangeCount(initialChangeCount)
      // Initialize with current clipboard content
      try {
        const lastText = await readWatchedText()
        lastTextHash = hashString(lastText)
      } catch {
        // Ignore initialization errors
      }
      if (options.images && storage) {
        try {
          const image = await readClipboardImageSnapshot()
          if (image) lastImageHash = hashBytes(image.hashBytes)
        } catch {
          // Ignore initialization errors
        }
      }

      // Pasteboard changeCount gates both reads: unchanged means nothing new to fetch.
      // `null` (unsupported platform / read failure) falls back to polling every tick.
      let imageCheckedCount: number | null = initialChangeCount
      let textCheckedCount: number | null = initialChangeCount

      const originAt = async (count: number | null): Promise<'hiven' | undefined> => {
        if (count === null) return undefined
        const { invoke } = await import('@tauri-apps/api/core')
        return await invoke<'hiven' | null>('clipboard_origin', { expectedCount: count }) ?? undefined
      }
      const unchanged = async (count: number | null) => count === null || count === await readClipboardChangeCount()
      const pollImage = async (count: number | null) => {
        const origin = await originAt(count)
        const image = await readClipboardImageSnapshot()
        if (image && await unchanged(count)) {
          const imageHash = hashBytes(image.hashBytes)
          if (imageHash !== lastImageHash) {
            const storedImage = await image.toStoredImage()
            // Remember the hash even when over the limit so the same image is not re-encoded every poll.
            lastImageHash = imageHash
            if (!options.maxImageBytes || storedImage.bytes.length <= options.maxImageBytes) {
              const blobRef = await storage!.blob.put({ bytes: storedImage.bytes, contentType: storedImage.contentType })
              const previewRef = storedImage.preview
                ? await storage!.blob.put(storedImage.preview).catch(() => null)
                : null
              const sourceApp = await readClipboardSourceApp()
              emitChange({
                kind: 'image',
                origin,
                blobId: blobRef.blobId,
                previewBlobId: previewRef?.blobId ?? blobRef.blobId,
                contentType: blobRef.contentType,
                byteSize: blobRef.byteSize,
                width: storedImage.width,
                height: storedImage.height,
                hash: imageHash,
                changedAt: Date.now(),
                sourceApp,
              })
            }
          }
        }
        imageCheckedCount = count
      }

      const pollText = async (count: number | null) => {
        const origin = await originAt(count)
        const currentText = await readWatchedText()
        if (!await unchanged(count)) return
        textCheckedCount = count
        if (!currentText) {
          // Copying A, then an image, then A again must register as a change.
          lastTextHash = ''
          return
        }

        const filePaths = options.files ? extractFilePaths(currentText) : []
        const currentHash = hashString(`${filePaths.length > 0 ? 'files' : 'text'}:${currentText}`)
        if (currentHash === lastTextHash && count === null) return

        const byteSize = new TextEncoder().encode(currentText).length
        lastTextHash = currentHash
        if (options.maxTextBytes && byteSize > options.maxTextBytes) return

        if (filePaths.length > 0) {
          const sourceApp = await readClipboardSourceApp()
          emitChange({
            kind: 'files',
            origin,
            paths: filePaths,
            fileNames: filePaths.map(fileNameForPath),
            hash: currentHash,
            changedAt: Date.now(),
            sourceApp,
          })
          return
        }

        if (options.text === false) return

        emitChange({
          kind: 'text',
          origin,
          text: currentText,
          byteSize,
          hash: currentHash,
          changedAt: Date.now(),
          sourceApp: await readClipboardSourceApp(),
        })
      }

      const unsubscribe = sharedClipboardChangeTicker.subscribe({
        pollIntervalMs: pollInterval,
        onTick: async ({ changeCount: count, now }) => {
          if (stopped || polling) return
          polling = true

          try {
            if (
              options.images &&
              storage &&
              // A known change is announced once: skipping it would lose the image.
              // Only blind polling (no change count) is throttled.
              (count === null ? now - lastImagePollAt >= imagePollInterval : count !== imageCheckedCount)
            ) {
              lastImagePollAt = now
              await pollImage(count)
            }

            if ((options.text !== false || options.files) && (count === null || count !== textCheckedCount)) {
              await pollText(count)
            }
          } catch (error) {
            console.warn('[plugin-clipboard] watch poll error:', error)
          } finally {
            polling = false
          }
        },
      })

      // Return unsubscribe function
      return () => {
        stopped = true
        unsubscribe()
      }
    },
  }
}
