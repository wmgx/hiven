/**
 * Read clipboard for the launcher context.
 *
 * Ordering matters for latency: both native clipboard reads are synchronous Tauri
 * commands that run on the *main thread*, and telemetry showed `read_clipboard_file_paths`
 * costing 2–4s per open while returning `count:0` every time (the common case is
 * copied text, not a Finder file). So read plain text first (one IPC), and only pay
 * the extra file-path IPC when the text is empty or actually looks like a bare
 * filename / path — the exact case where the text flavor is ambiguous and the real
 * Finder path is worth resolving. `detectClipboardFilePath` already recognizes that
 * shape from text, so no detection is lost.
 *
 * Each await is timed under `clipboard-read:<step>` so a single repro pinpoints cost.
 */

import { detectClipboardFilePath, detectClipboardType, hashClipboardText, type ClipboardSnapshot } from './clipboardSnapshot'
import { launcherPerfNow, logLauncherPerf, logLauncherPerfDuration } from '../../workspace/launcher/perf'
import { readNativeClipboardChangeCount, readNativeClipboardText, readNativePublicImagePng } from '../../workspace/nativeClipboard'

let cachedSnapshot: { changeCount: number; snapshot: ClipboardSnapshot } | null = null

export function resetLauncherClipboardCache(): void {
  cachedSnapshot = null
}

async function readClipboardFilePath(): Promise<string[] | null> {
  try {
    const t0 = launcherPerfNow()
    const { invoke } = await import('@tauri-apps/api/core')
    const paths = await invoke<string[]>('read_clipboard_file_paths')
    logLauncherPerfDuration('clipboard-read:invoke-file-paths', t0, {
      kind: 'perf',
      count: Array.isArray(paths) ? paths.length : 0,
    })
    if (Array.isArray(paths) && paths.length > 0) {
      return paths
    }
  } catch {
    // Not in Tauri, or command unavailable.
  }
  return null
}

function hashSampledRgba(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): string {
  // FNV-1a over dimensions + evenly sampled bytes so 20MB Retina screenshots hash in <0.1ms.
  let hash = 0x811c9dc5
  const mix = (n: number) => {
    hash ^= n & 0xff
    hash = Math.imul(hash, 0x01000193)
  }
  mix(width); mix(width >>> 8); mix(height); mix(height >>> 8)
  const len = rgba.byteLength
  mix(len); mix(len >>> 8); mix(len >>> 16)
  const step = Math.max(1, Math.floor(len / 512))
  for (let i = 0; i < len; i += step) mix(rgba[i])
  if (len > 0) mix(rgba[len - 1])
  return `img:${width}x${height}:${(hash >>> 0).toString(16)}`
}

function encodeCanvasPngAsync(canvas: HTMLCanvasElement): Promise<string | null> {
  if (typeof canvas.toBlob !== 'function') {
    return Promise.resolve(canvas.toDataURL('image/png'))
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) { resolve(null); return }
      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(blob)
    }, 'image/png')
  })
}

export async function readLauncherClipboard(): Promise<ClipboardSnapshot> {
  const beforeCount = await readNativeClipboardChangeCount()
  if (beforeCount !== null && cachedSnapshot?.changeCount === beforeCount) {
    logLauncherPerf('clipboard-read:cache-hit', {
      kind: 'perf',
      changeCount: beforeCount,
      detectedType: cachedSnapshot.snapshot.detectedType,
    })
    return cachedSnapshot.snapshot
  }

  const rememberSnapshot = async (
    snapshot: ClipboardSnapshot,
    confirmedCount?: number | null,
  ): Promise<ClipboardSnapshot> => {
    if (beforeCount === null) return snapshot
    const finalCount = confirmedCount !== undefined
      ? confirmedCount
      : await readNativeClipboardChangeCount()
    if (finalCount === beforeCount) {
      cachedSnapshot = { changeCount: beforeCount, snapshot }
    }
    return snapshot
  }

  // 1) Plain text — the common case, single main-thread IPC.
  // Never fall back to navigator.clipboard.readText() here: in WKWebView that
  // pops a native English "Paste" chip on the focused search field.
  const t1 = launcherPerfNow()
  const text = await readNativeClipboardText()
  logLauncherPerfDuration('clipboard-read:read-text', t1, { kind: 'perf', textLength: text.length })

  // 2) Only resolve the real Finder file path when the text is empty or looks like
  //    a bare filename / path. Skips the 2–4s file-path IPC for ordinary text/URLs.
  if (!text || detectClipboardFilePath(text)) {
    const files = await readClipboardFilePath()
    if (files) {
      return rememberSnapshot({
        text: '',
        files,
        detectedType: 'files',
        hash: hashClipboardText(JSON.stringify(files)),
      })
    }
  }

  if (text) {
    return rememberSnapshot({
      text,
      hash: hashClipboardText(text),
      detectedType: detectClipboardType(text),
    })
  }

  // 3) Fast native PNG path: avoids 10MB+ RGBA IPC + main-thread Canvas PNG re-encode.
  const tImg = launcherPerfNow()
  const fastImage = await readNativePublicImagePng()
  if (fastImage === null) {
    logLauncherPerfDuration('clipboard-read:encode-image', tImg, {
      kind: 'perf',
      hasImage: false,
      width: 0,
      height: 0,
      fastPath: true,
    })
    return rememberSnapshot({ text: '', hash: hashClipboardText(''), detectedType: 'unknown' })
  }
  if (fastImage) {
    logLauncherPerfDuration('clipboard-read:encode-image', tImg, {
      kind: 'perf',
      hasImage: true,
      width: fastImage.width,
      height: fastImage.height,
      fastPath: true,
    })
    return rememberSnapshot(
      {
        text: '',
        image: { dataUrl: fastImage.dataUrl, width: fastImage.width, height: fastImage.height },
        detectedType: 'image',
        hash: fastImage.hash,
      },
      fastImage.changeCount,
    )
  }

  try {
    const { readImage } = await import('../../workspace/nativeClipboard')
    const { isValidNativeImageSize, renderRgbaToCanvas, withImageHandle } = await import('../../workspace/nativeImageHandle')
    const image = await withImageHandle(await readImage(), async (handle) => {
      const { width, height } = await handle.size()
      if (!isValidNativeImageSize(width, height)) return null
      const rgba = await handle.rgba()
      if (rgba.byteLength !== width * height * 4) return null
      const bytes = new Uint8ClampedArray(rgba)
      const hash = hashSampledRgba(bytes, width, height)
      const dataUrl = await renderRgbaToCanvas(bytes, width, height, encodeCanvasPngAsync)
      if (!dataUrl) return null
      return { dataUrl, width, height, hash }
    })
    logLauncherPerfDuration('clipboard-read:encode-image', tImg, {
      kind: 'perf',
      hasImage: Boolean(image),
      width: image?.width ?? 0,
      height: image?.height ?? 0,
      fastPath: false,
    })
    if (image) {
      return rememberSnapshot({
        text: '',
        image: { dataUrl: image.dataUrl, width: image.width, height: image.height },
        detectedType: 'image',
        hash: image.hash,
      })
    }
  } catch { /* Empty or non-image clipboard; no browser permission fallback. */ }
  return rememberSnapshot({ text: '', hash: hashClipboardText(''), detectedType: 'unknown' })
}
